// The role grants of the capability draft (`roleGrants`) and the rows of the grant preview, request and
// invocation tables of the capability grants section. Text comes through the `t` function (tPortal), so these
// helpers stay free of the DOM.
import { parseLayer } from './capability-draft.js';

const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const ROLE_FIELDS = Object.freeze([
  'grant',
  'decide',
]);

/**
 * @typedef {(key: string, params?: Record<string, unknown>) => string} Translate
 */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {Record<string, any>} document
 * @returns {string[]}
 */
export function roleNames(document) {
  return Object.keys(isObject(document.roleGrants) ? document.roleGrants : {});
}

/**
 * @param {Record<string, any>} document
 * @param {string} role
 * @returns {{grant: string[], decide: string[]}}
 */
export function roleGrantOf(document, role) {
  let value = isObject(document.roleGrants) ? document.roleGrants[role] : null;
  return {
    grant: Array.isArray(value?.grant) ? value.grant : [],
    decide: Array.isArray(value?.decide) ? value.decide : [],
  };
}

/**
 * Add a role with an empty grant; null when the name is not a valid role.
 * @param {Record<string, any>} document
 * @param {string} text
 * @returns {string|null}
 */
export function addRole(document, text) {
  let role = String(text ?? '').trim();
  if (!ROLE_RE.test(role)) return null;
  if (!isObject(document.roleGrants)) document.roleGrants = {};
  if (!isObject(document.roleGrants[role])) {
    document.roleGrants[role] = {
      grant: [],
    };
  }
  return role;
}

/**
 * @param {Record<string, any>} document
 * @param {string} role
 * @param {'grant'|'decide'} field
 * @param {string[]} list
 */
export function setRoleList(document, role, field, list) {
  let grants = roleGrantOf(document, role);
  grants[field] = list;
  document.roleGrants = {
    ...(isObject(document.roleGrants) ? document.roleGrants : {}),
    [role]: Object.fromEntries(ROLE_FIELDS.filter(name => name === 'grant' || grants[name].length).map(name => [
      name,
      grants[name],
    ])),
  };
}

/**
 * @param {Record<string, any>} document
 * @param {string} role
 */
export function removeRole(document, role) {
  if (isObject(document.roleGrants)) delete document.roleGrants[role];
}

/**
 * Where the grant preview resolves: the workflow and step of the selected layer.
 * @param {string} layerKey
 * @returns {{workflowId: string|null, stepId: string|null}}
 */
export function grantContext(layerKey) {
  let layer = parseLayer(layerKey);
  return {
    workflowId: layer.workflowId ?? null,
    stepId: layer.stepId ?? null,
  };
}

function isolationText(isolation, t) {
  if (!isolation) return '-';
  let mode = isolation.effective ?? t('grants.isolationBlocked', { reason: isolation.blocked ?? '-' });
  return t('grants.isolationText', {
    required: isolation.required,
    effective: mode,
    profile: isolation.profile ?? '-',
  });
}

function sourceText(source, t) {
  if (!source) return '-';
  if (source.startsWith('approval:')) return t('grants.source.approval', { id: source.slice('approval:'.length) });
  return t(`grants.source.${source}`);
}

/**
 * @param {Translate} t
 */
export function grantColumns(t) {
  return [
    {
      key: 'role',
      label: t('grants.column.role'),
      pinned: 'left',
      width: 130,
    },
    {
      key: 'status',
      label: t('grants.column.status'),
      pinned: 'left',
    },
    ...['capability', 'source', 'reason', 'resource', 'isolation'].map(key => ({
      key,
      label: t(`grants.column.${key}`),
    })),
  ];
}

/**
 * @param {Array<{role: string, rows: object[]}>} grants the preview's grants
 * @param {Translate} t
 */
export function grantTableRows(grants, t) {
  return grants.flatMap(({ role, rows }) => rows.map(row => ({
    id: `${role}|${row.capability}`,
    role: {
      text: role,
    },
    status: {
      badge: row.status === 'granted'
        ? {
          label: t(row.requested ? 'grants.grantedRequested' : 'grants.granted'),
          variant: 'success',
        }
        : {
          label: row.reason ?? t('grants.denied'),
          variant: 'error',
        },
    },
    capability: {
      text: row.capability,
    },
    source: {
      text: sourceText(row.source, t),
    },
    reason: {
      text: row.message ?? '-',
    },
    resource: {
      text: row.resource ?? '-',
    },
    isolation: {
      text: isolationText(row.isolation, t),
    },
  })));
}

/**
 * @param {Translate} t
 */
export function requestColumns(t) {
  return [
    {
      key: 'state',
      label: t('grants.column.state'),
      pinned: 'left',
    },
    ...['capability', 'kind', 'task', 'reason', 'decision'].map(key => ({
      key,
      label: t(`grants.column.${key}`),
    })),
  ];
}

const STATE_VARIANTS = {
  pending: 'warning',
  approved: 'success',
  rejected: 'neutral',
};

function decisionText(request, t) {
  let parts = [];
  if (request.decision) {
    let by = request.decision.by.kind === 'human' ? request.decision.by.name : `${request.decision.by.role ?? '-'} (${request.decision.by.taskId ?? '-'})`;
    parts.push(t('grants.decisionBy', {
      by,
      note: request.decision.note || '-',
    }));
  }
  if (request.refusals?.length) {
    parts.push(t('grants.refusedAttempts', {
      codes: request.refusals.map(item => item.code).join(', '),
    }));
  }
  return parts.join('; ') || '-';
}

/**
 * @param {Array<object>} requests
 * @param {Translate} t
 */
export function requestTableRows(requests, t) {
  return requests.map(request => ({
    id: request.id,
    state: {
      badge: {
        label: t(`grants.state.${request.state}`),
        variant: STATE_VARIANTS[request.state] ?? 'neutral',
      },
    },
    capability: {
      text: request.capability,
    },
    kind: {
      text: request.kind === 'reassignment' ? t('grants.kind.reassignment', { role: request.toRole }) : t('grants.kind.approval'),
    },
    task: {
      text: `${request.taskId} (${request.role ?? '-'})`,
    },
    reason: {
      text: request.reason || '-',
    },
    decision: {
      text: decisionText(request, t),
    },
  }));
}

/**
 * @param {Translate} t
 */
export function invocationColumns(t) {
  return [
    {
      key: 'state',
      label: t('grants.column.state'),
      pinned: 'left',
    },
    ...['capability', 'task', 'source', 'resource', 'isolation', 'reason'].map(key => ({
      key,
      label: t(`grants.column.${key}`),
    })),
  ];
}

const RECORD_VARIANTS = {
  succeeded: 'success',
  refused: 'error',
  failed: 'error',
  deduplicated: 'neutral',
};

/**
 * @param {Array<object>} records invocation records, newest first
 * @param {Translate} t
 */
export function invocationTableRows(records, t) {
  return records.map(record => ({
    id: record.invocation,
    state: {
      badge: {
        label: record.state,
        variant: RECORD_VARIANTS[record.state] ?? 'warning',
      },
    },
    capability: {
      text: record.capability,
    },
    task: {
      text: `${record.taskId ?? '-'} (${record.grant?.role ?? record.consumer?.role ?? '-'})`,
    },
    source: {
      text: sourceText(record.grant?.capability?.source ?? null, t),
    },
    resource: {
      text: record.route?.resource ?? record.grant?.capability?.resource ?? '-',
    },
    isolation: {
      text: record.isolation ? t('grants.isolationRun', {
        required: record.isolation.required,
        effective: record.isolation.effective ?? t('grants.isolationBlocked', { reason: record.isolation.blocked ?? '-' }),
      }) : '-',
    },
    reason: {
      text: record.error ? `${record.error.details?.reason ?? record.error.code}: ${record.error.message}` : '-',
    },
  }));
}
