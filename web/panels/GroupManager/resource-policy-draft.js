// The resource editor's draft: rows for one policy layer (global or a project) built from the saved
// policy document, and the edits that write a row field back into the document. An empty field
// removes the layer's own value, so the layer inherits it again. No DOM here.

const GLOBAL_LAYER = 'global';
const PROJECT_PREFIX = 'project:';
const LIMIT_FIELDS = {
  softSeconds: 'softSeconds',
  hardSeconds: 'hardSeconds',
};

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function child(parent, key) {
  if (!isObject(parent[key])) parent[key] = {};
  return parent[key];
}

export function setOrDelete(target, key, value) {
  if (value === '' || value === null || value === undefined) delete target[key];
  else target[key] = value;
}

export function pruneEmpty(target, path) {
  let [head, ...rest] = path;
  if (!isObject(target[head])) return;
  if (rest.length) pruneEmpty(target[head], rest);
  if (!Object.keys(target[head]).length) delete target[head];
}

/**
 * @param {string} layer `global` or `project:<id>`
 * @returns {string|null}
 */
export function layerProjectId(layer) {
  return layer?.startsWith(PROJECT_PREFIX) ? layer.slice(PROJECT_PREFIX.length) : null;
}

/**
 * @param {string|null} projectId
 * @returns {string}
 */
export function layerOf(projectId) {
  return projectId ? `${PROJECT_PREFIX}${projectId}` : GLOBAL_LAYER;
}

/**
 * The editable object of a layer inside `modelRouting`: the root for the global layer,
 * `projects[id]` for a project layer.
 *
 * @param {object} modelRouting
 * @param {string} layer
 * @param {boolean} [create]
 * @returns {object}
 */
export function layerTarget(modelRouting, layer, create = false) {
  let projectId = layerProjectId(layer);
  if (!projectId) return modelRouting;
  if (!create) return modelRouting.projects?.[projectId] ?? {};
  return child(child(modelRouting, 'projects'), projectId);
}

function limitText(limit, field) {
  return limit?.[field] === undefined ? '' : String(limit[field]);
}

/**
 * One row per stage that runs a model: the layer's own tier, model pin, tool ceiling and limits, with
 * the inherited value as the placeholder.
 *
 * @param {object} modelRouting raw saved or draft `modelRouting`
 * @param {object} effective merged global policy (built-in defaults plus the saved root)
 * @param {string} layer
 * @param {string[]} stages
 * @returns {object[]}
 */
export function stageRows(modelRouting, effective, layer, stages) {
  let own = layerTarget(modelRouting, layer);
  let isGlobal = layer === GLOBAL_LAYER;
  return stages.map((stage) => {
    let inheritedLimit = effective.limits?.stages?.[stage] ?? effective.limits?.default ?? {};
    return {
      group: 'stage',
      key: stage,
      label: stage,
      tier: own.stages?.[stage] ?? '',
      tierPlaceholder: isGlobal ? 'built-in' : effective.stages?.[stage] ?? '',
      model: own.overrides?.stages?.[stage] ?? '',
      modelPlaceholder: isGlobal ? 'by tier' : effective.overrides?.stages?.[stage] ?? 'by tier',
      approvalMode: isGlobal ? modelRouting.toolCeilings?.stages?.[stage] ?? '' : '',
      showApprovalMode: isGlobal,
      showLimits: true,
      softSeconds: limitText(own.limits?.stages?.[stage], 'softSeconds'),
      softPlaceholder: String(inheritedLimit.softSeconds ?? ''),
      hardSeconds: limitText(own.limits?.stages?.[stage], 'hardSeconds'),
      hardPlaceholder: String(inheritedLimit.hardSeconds ?? ''),
    };
  });
}

/**
 * One row per role the layer or the global policy assigns, plus the roles the caller names.
 *
 * @param {object} modelRouting
 * @param {object} effective
 * @param {string} layer
 * @param {string[]} [extraRoles]
 * @returns {object[]}
 */
export function roleRows(modelRouting, effective, layer, extraRoles = []) {
  let own = layerTarget(modelRouting, layer);
  let isGlobal = layer === GLOBAL_LAYER;
  let roles = new Set([
    ...Object.keys(effective.roles ?? {}),
    ...Object.keys(effective.overrides?.roles ?? {}),
    ...Object.keys(own.roles ?? {}),
    ...Object.keys(own.overrides?.roles ?? {}),
    ...extraRoles,
  ]);
  return [...roles].sort().map(role => ({
    group: 'role',
    key: role,
    label: role,
    tier: own.roles?.[role] ?? '',
    tierPlaceholder: isGlobal ? 'by stage' : effective.roles?.[role] ?? 'by stage',
    model: own.overrides?.roles?.[role] ?? '',
    modelPlaceholder: isGlobal ? 'by tier' : effective.overrides?.roles?.[role] ?? 'by tier',
    approvalMode: '',
    showApprovalMode: false,
    showLimits: false,
    softSeconds: '',
    softPlaceholder: '',
    hardSeconds: '',
    hardPlaceholder: '',
  }));
}

/**
 * The exact model of every tier per provider (global layer only).
 *
 * @param {object} modelRouting
 * @param {object} effective
 * @param {string[]} tiers
 * @returns {object[]}
 */
export function modelRows(modelRouting, effective, tiers) {
  return Object.keys(effective.models ?? {}).sort().map(provider => ({
    provider,
    models: tiers.map(tier => ({
      provider,
      tier,
      value: modelRouting.models?.[provider]?.[tier] ?? '',
      placeholder: effective.models?.[provider]?.[tier] ?? '',
    })),
  }));
}

const ROW_EDITS = {
  stage: {
    tier: (target, key, value) => {
      setOrDelete(child(target, 'stages'), key, value);
      pruneEmpty(target, ['stages']);
    },
    model: (target, key, value) => {
      setOrDelete(child(child(target, 'overrides'), 'stages'), key, value);
      pruneEmpty(target, ['overrides', 'stages']);
    },
    approvalMode: (target, key, value) => {
      setOrDelete(child(child(target, 'toolCeilings'), 'stages'), key, value);
      pruneEmpty(target, ['toolCeilings', 'stages']);
    },
    softSeconds: (target, key, value) => editLimit(target, key, LIMIT_FIELDS.softSeconds, value),
    hardSeconds: (target, key, value) => editLimit(target, key, LIMIT_FIELDS.hardSeconds, value),
  },
  role: {
    tier: (target, key, value) => {
      setOrDelete(child(target, 'roles'), key, value);
      pruneEmpty(target, ['roles']);
    },
    model: (target, key, value) => {
      setOrDelete(child(child(target, 'overrides'), 'roles'), key, value);
      pruneEmpty(target, ['overrides', 'roles']);
    },
  },
};

function editLimit(target, stage, field, value) {
  let limit = child(child(child(target, 'limits'), 'stages'), stage);
  setOrDelete(limit, field, value === '' ? '' : Number(value));
  pruneEmpty(target, ['limits', 'stages', stage]);
  pruneEmpty(target, ['limits', 'stages']);
  pruneEmpty(target, ['limits']);
}

/**
 * Write one edited row field into the draft `modelRouting` (mutates it).
 *
 * @param {object} modelRouting
 * @param {string} layer
 * @param {{group: string, key: string, field: string, value: string}} edit
 */
export function applyRowEdit(modelRouting, layer, edit) {
  let handler = ROW_EDITS[edit.group]?.[edit.field];
  if (!handler) return;
  handler(layerTarget(modelRouting, layer, true), edit.key, edit.value);
  let projectId = layerProjectId(layer);
  if (projectId) {
    pruneEmpty(modelRouting, ['projects', projectId]);
    pruneEmpty(modelRouting, ['projects']);
  }
}

/**
 * Write one provider/tier model into the draft (global layer).
 *
 * @param {object} modelRouting
 * @param {string} provider
 * @param {string} tier
 * @param {string} value
 */
export function applyModelEdit(modelRouting, provider, tier, value) {
  setOrDelete(child(child(modelRouting, 'models'), provider), tier, value);
  pruneEmpty(modelRouting, ['models', provider]);
  pruneEmpty(modelRouting, ['models']);
}

const LAYER_FIELD_EDITS = {
  maxTier: (target, value) => setOrDelete(target, 'maxTier', value),
  approvalMode: (target, value, layer) => {
    if (layer === GLOBAL_LAYER) {
      setOrDelete(child(target, 'toolCeilings'), 'default', value);
      pruneEmpty(target, ['toolCeilings']);
    } else {
      setOrDelete(target, 'approvalMode', value);
    }
  },
  provider: (target, value) => setOrDelete(target, 'provider', value),
  softSeconds: (target, value) => editDefaultLimit(target, LIMIT_FIELDS.softSeconds, value),
  hardSeconds: (target, value) => editDefaultLimit(target, LIMIT_FIELDS.hardSeconds, value),
  allowPremium: (target, value) => setOrDelete(target, 'allowPremium', value ? true : ''),
  maxSteps: (target, value) => {
    setOrDelete(child(target, 'escalation'), 'maxSteps', value === '' ? '' : Number(value));
    pruneEmpty(target, ['escalation']);
  },
  onMismatch: (target, value) => {
    setOrDelete(child(target, 'observedModel'), 'onMismatch', value);
    pruneEmpty(target, ['observedModel']);
  },
  contextBudget: (target, value) => {
    setOrDelete(child(target, 'contextBudget'), 'tokens', value === '' ? '' : Number(value));
    pruneEmpty(target, ['contextBudget']);
  },
};

const DELEGATION_FIELD = /^delegation\.(\w+)$/;

// A delegation limit of the layer (`delegation.<key>`): a number, or empty to inherit. A project layer
// only lowers the global limits (Agent Pool delegation-limits.js).
function delegationEdit(field) {
  let key = DELEGATION_FIELD.exec(field)?.[1];
  if (!key) return null;
  return (target, value) => {
    setOrDelete(child(target, 'delegation'), key, value === '' ? '' : Number(value));
    pruneEmpty(target, ['delegation']);
  };
}

function editDefaultLimit(target, field, value) {
  setOrDelete(child(child(target, 'limits'), 'default'), field, value === '' ? '' : Number(value));
  pruneEmpty(target, ['limits', 'default']);
  pruneEmpty(target, ['limits']);
}

/**
 * Write one layer-wide field (ceilings, default limits, escalation, observed-model action, orchestrator
 * context budget) into the draft.
 *
 * @param {object} modelRouting
 * @param {string} layer
 * @param {string} field
 * @param {string|boolean} value
 */
export function applyLayerEdit(modelRouting, layer, field, value) {
  let handler = LAYER_FIELD_EDITS[field] ?? delegationEdit(field);
  if (!handler) return;
  handler(layerTarget(modelRouting, layer, true), value, layer);
  let projectId = layerProjectId(layer);
  if (projectId) {
    pruneEmpty(modelRouting, ['projects', projectId]);
    pruneEmpty(modelRouting, ['projects']);
  }
}

/**
 * The layer-wide values of a layer for the form, with inherited values as placeholders.
 *
 * @param {object} modelRouting
 * @param {object} effective
 * @param {string} layer
 * @returns {object}
 */
export function layerFields(modelRouting, effective, layer) {
  let own = layerTarget(modelRouting, layer);
  let isGlobal = layer === GLOBAL_LAYER;
  return {
    maxTier: own.maxTier ?? '',
    maxTierPlaceholder: isGlobal ? effective.maxTier : `global: ${effective.maxTier}`,
    approvalMode: (isGlobal ? own.toolCeilings?.default : own.approvalMode) ?? '',
    approvalModePlaceholder: isGlobal ? effective.toolCeilings?.default : `global: ${effective.toolCeilings?.default}`,
    provider: isGlobal ? '' : own.provider ?? '',
    softSeconds: limitText(own.limits?.default, 'softSeconds'),
    softPlaceholder: String(effective.limits?.default?.softSeconds ?? ''),
    hardSeconds: limitText(own.limits?.default, 'hardSeconds'),
    hardPlaceholder: String(effective.limits?.default?.hardSeconds ?? ''),
    allowPremium: Boolean(effective.allowPremium),
    maxSteps: modelRouting.escalation?.maxSteps === undefined ? '' : String(modelRouting.escalation.maxSteps),
    maxStepsPlaceholder: String(effective.escalation?.maxSteps ?? ''),
    onMismatch: modelRouting.observedModel?.onMismatch ?? '',
    onMismatchPlaceholder: effective.observedModel?.onMismatch ?? '',
    contextBudget: own.contextBudget?.tokens === undefined ? '' : String(own.contextBudget.tokens),
    // Without a saved number the threshold is half of the window of the model that runs the turn.
    contextBudgetPlaceholder: effective.contextBudget?.source === 'built-in' ? '50%' : String(effective.contextBudget?.tokens ?? ''),
    delegation: {
      ...(own.delegation ?? {}),
    },
  };
}

const SOURCE_FIELDS = ['provider', 'model', 'tier', 'maxTier', 'approvalMode', 'limits'];

// The values a more specific layer than global decided, or "global" when none did.
function sourceText(sources, allGlobalText) {
  let specific = SOURCE_FIELDS
    .filter(field => sources[field] && sources[field] !== 'global')
    .map(field => `${field}: ${sources[field]}`);
  return specific.length ? specific.join(', ') : allGlobalText;
}

/**
 * Table rows of the effective-route preview.
 *
 * @param {object[]} rows preview rows from the server
 * @param {(consultation: object|null|undefined) => string} consultationText
 * @param {string} allGlobalText shown when no more specific layer decided a value
 * @returns {object[]}
 */
export function previewTableRows(rows, consultationText, allGlobalText) {
  return rows.map(row => ({
    id: row.stage,
    stage: {
      text: row.stage,
    },
    provider: {
      text: row.executor?.required?.length ? `${row.provider ?? '-'} (needs ${row.executor.required.join(', ')})` : row.provider ?? '-',
    },
    model: {
      text: row.tier ? `${row.model ?? '-'} (${row.tier})` : row.model ?? '-',
    },
    ceiling: {
      text: `${row.maxTier ?? '-'} / ${row.approvalMode ?? '-'}${row.readOnly ? ' / read-only' : ''}`,
    },
    limits: {
      text: row.softSeconds ? `${row.softSeconds} s / ${row.hardSeconds} s` : '-',
    },
    sources: {
      text: sourceText(row.sources ?? {}, allGlobalText),
    },
    consultation: {
      text: consultationText(row.consultation),
    },
    verdict: {
      badge: {
        label: row.allowed ? 'allowed' : row.refusal?.reason ?? 'refused',
        variant: row.allowed ? 'success' : 'error',
      },
    },
  }));
}

/**
 * Table rows of the delegation limits of the previewed project: value, the layer that set it, and
 * whether it is enforced, enforced at launch only, or only measured.
 *
 * @param {object[]} rows `delegation` rows of the preview
 * @returns {object[]}
 */
export function delegationTableRows(rows) {
  return rows.map(row => ({
    id: row.key,
    key: {
      text: row.key,
    },
    value: {
      text: row.value === null || row.value === undefined ? '-' : String(row.value),
    },
    source: {
      text: row.source ?? '-',
    },
    enforcement: {
      badge: {
        label: row.enforcement,
        variant: row.enforcement === 'enforced' ? 'success' : row.enforcement === 'measured' ? 'neutral' : 'warning',
      },
    },
    at: {
      text: row.at,
    },
  }));
}

/**
 * @param {Array<{path: string, stage: string, softSeconds: number|null, hardSeconds: number|null, source: string, countsFrom: string}>} rows
 * @param {{paths: Record<string, string>, countsFrom: Record<string, string>}} labels
 */
export function runLimitTableRows(rows, labels) {
  return rows.map(row => ({
    id: row.path,
    path: {
      text: labels.paths[row.path] ?? row.path,
    },
    stage: {
      text: row.stage,
    },
    limits: {
      text: row.softSeconds ? `${row.softSeconds} s / ${row.hardSeconds} s` : '-',
    },
    source: {
      text: row.source,
    },
    countsFrom: {
      text: labels.countsFrom[row.countsFrom] ?? row.countsFrom,
    },
  }));
}
