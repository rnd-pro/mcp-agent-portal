// The draft of `agentPortal.capabilities` edited by the workflow capabilities card: its layers, the entry of one
// capability at one layer, and the rows of the resource and preview tables. Layer keys are `global`,
// `project:<id>`, `workflow:<workflow>` and `step:<workflow>/<step>`; workflow and step ids never contain a slash.
// Text comes through the `t` function the card passes (tPortal), so these helpers stay free of the DOM.

export const ALL_CAPABILITIES = '*';
export const GLOBAL_LAYER = 'global';
const LAYER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * @typedef {(key: string, params?: Record<string, unknown>) => string} Translate
 * @typedef {{kind: 'global'|'project'|'workflow'|'step', projectId?: string, workflowId?: string, stepId?: string}} CapabilityLayer
 */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isEmptyValue(value) {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

/**
 * @param {string} key
 * @returns {CapabilityLayer}
 */
export function parseLayer(key) {
  if (key === GLOBAL_LAYER) {
    return {
      kind: 'global',
    };
  }
  let colon = key.indexOf(':');
  let kind = key.slice(0, colon);
  let rest = key.slice(colon + 1);
  if (kind === 'step') {
    let slash = rest.indexOf('/');
    return {
      kind,
      workflowId: rest.slice(0, slash),
      stepId: rest.slice(slash + 1),
    };
  }
  if (kind === 'workflow') {
    return {
      kind,
      workflowId: rest,
    };
  }
  return {
    kind: 'project',
    projectId: rest,
  };
}

/**
 * The capability table of a layer: capability name to its entry. With `create` the missing objects on the way
 * are added to the document.
 *
 * @param {Record<string, any>} document
 * @param {string} key
 * @param {boolean} create
 * @returns {Record<string, any>|null}
 */
function layerTable(document, key, create) {
  let child = (parent, name) => {
    if (!parent) return null;
    if (!isObject(parent[name])) {
      if (!create) return null;
      parent[name] = {};
    }
    return parent[name];
  };
  let layer = parseLayer(key);
  if (layer.kind === 'global') return child(document, 'global');
  if (layer.kind === 'project') return child(child(document, 'projects'), layer.projectId);
  let workflow = child(child(document, 'workflows'), layer.workflowId);
  if (layer.kind === 'workflow') return child(workflow, 'defaults');
  return child(child(workflow, 'steps'), layer.stepId);
}

/**
 * The layers a draft can edit: global, every known or configured project, and every workflow and step the
 * draft names.
 *
 * @param {Record<string, any>} document
 * @param {Array<{id: string, name: string}>} projects
 * @param {Translate} t
 * @returns {Array<{value: string, label: string}>}
 */
export function layerOptions(document, projects, t) {
  let names = new Map(projects.map(project => [project.id, project.name]));
  let projectIds = new Set([
    ...projects.map(project => project.id),
    ...Object.keys(isObject(document.projects) ? document.projects : {}),
  ]);
  let options = [
    {
      value: GLOBAL_LAYER,
      label: t('capabilities.layerGlobal'),
    },
  ];
  for (let id of [...projectIds].sort()) {
    options.push({
      value: `project:${id}`,
      label: t('capabilities.layerProject', { name: names.get(id) ?? id }),
    });
  }
  let workflows = isObject(document.workflows) ? document.workflows : {};
  for (let workflowId of Object.keys(workflows).sort()) {
    options.push({
      value: `workflow:${workflowId}`,
      label: t('capabilities.layerWorkflow', { name: workflowId }),
    });
    for (let stepId of Object.keys(isObject(workflows[workflowId]?.steps) ? workflows[workflowId].steps : {}).sort()) {
      options.push({
        value: `step:${workflowId}/${stepId}`,
        label: t('capabilities.layerStep', {
          workflow: workflowId,
          step: stepId,
        }),
      });
    }
  }
  return options;
}

/**
 * Add an empty step layer named `workflow/step` to the draft.
 *
 * @param {Record<string, any>} document
 * @param {string} text
 * @returns {string|null} the new layer key, or null when the text does not name a workflow and a step
 */
export function addStepLayer(document, text) {
  let [workflowId, stepId, ...rest] = String(text ?? '').trim().split('/');
  if (rest.length || !LAYER_ID_RE.test(workflowId ?? '') || !LAYER_ID_RE.test(stepId ?? '')) return null;
  let key = `step:${workflowId}/${stepId}`;
  layerTable(document, key, true);
  return key;
}

/**
 * The project a layer previews: its own project, or none.
 *
 * @param {string} key
 * @returns {string|null}
 */
export function layerProjectId(key) {
  let layer = parseLayer(key);
  return layer.kind === 'project' ? layer.projectId ?? null : null;
}

/**
 * @param {Record<string, any>} document
 * @param {string} key
 * @param {string} capability
 * @returns {Record<string, any>} a copy of the entry this layer sets for the capability (empty when it sets none)
 */
export function entryOf(document, key, capability) {
  let entry = layerTable(document, key, false)?.[capability];
  return isObject(entry) ? structuredClone(entry) : {};
}

/**
 * Set or clear one setting of a capability at a layer. An empty value (blank, null or an empty list) removes the
 * setting, and an entry without settings is removed, so the layer inherits again.
 *
 * @param {Record<string, any>} document
 * @param {string} key
 * @param {string} capability
 * @param {string} field
 * @param {unknown} value
 */
export function applyEntryEdit(document, key, capability, field, value) {
  let table = layerTable(document, key, true);
  let entry = isObject(table[capability]) ? table[capability] : {};
  if (isEmptyValue(value)) delete entry[field];
  else entry[field] = value;
  if (Object.keys(entry).length) table[capability] = entry;
  else delete table[capability];
}

/**
 * The override record of an entry after one of its two fields changed: both fields or none.
 *
 * @param {Record<string, any>} entry
 * @param {'approvedBy'|'reason'} field
 * @param {string} value
 * @returns {{approvedBy: string, reason: string}|null}
 */
export function overrideWith(entry, field, value) {
  let next = {
    approvedBy: String(entry.override?.approvedBy ?? ''),
    reason: String(entry.override?.reason ?? ''),
    [field]: value.trim(),
  };
  return next.approvedBy || next.reason ? next : null;
}

/**
 * Checkbox rows of a resource or effect list; nothing checked means the layer sets no list.
 *
 * @param {string} field
 * @param {string[]} ids
 * @param {unknown} own
 * @returns {Array<{field: string, id: string, checked: boolean}>}
 */
export function choiceRows(field, ids, own) {
  let selected = new Set(Array.isArray(own) ? own : []);
  return ids.map(id => ({
    field,
    id,
    checked: selected.has(id),
  }));
}

/**
 * @param {Array<object>} resources the preview's resources
 * @param {string} capability
 * @returns {Array<object>} the resources offering the capability (all of them for `*`)
 */
export function resourcesFor(resources, capability) {
  return capability === ALL_CAPABILITIES ? resources : resources.filter(resource => resource.capabilities.includes(capability));
}

/**
 * @param {object} resource
 * @returns {string} the pin value of a resource: `id@model` when it names a model
 */
export function pinOf(resource) {
  return resource.model ? `${resource.id}@${resource.model}` : resource.id;
}

/**
 * @param {Translate} t
 */
export function resourceColumns(t) {
  return [
    {
      key: 'resource',
      label: t('capabilities.column.resource'),
      pinned: 'left',
    },
    ...['capabilities', 'kind', 'cost', 'limits', 'credential'].map(key => ({
      key,
      label: t(`capabilities.column.${key}`),
    })),
    {
      key: 'availability',
      label: t('capabilities.column.availability'),
    },
  ];
}

/**
 * @param {Translate} t
 */
// Applies to and Check are pinned on the left, as in the routes table of the resource editor, so a narrow pane
// scrolls only the details. Applies to has a width because the next pinned column is offset by it.
export function routeColumns(t) {
  return [
    {
      key: 'where',
      label: t('capabilities.column.where'),
      pinned: 'left',
      width: 150,
    },
    {
      key: 'check',
      label: t('capabilities.column.check'),
      pinned: 'left',
    },
    ...['capability', 'resource', 'cost', 'sources', 'ceilings', 'pin', 'rejected'].map(key => ({
      key,
      label: t(`capabilities.column.${key === 'capability' ? 'capabilities' : key}`),
    })),
  ];
}

function availabilityBadge(resource, t) {
  if (!resource.enabled) {
    return {
      label: t('capabilities.disabled'),
      variant: 'neutral',
    };
  }
  let state = resource.availability;
  return state?.available
    ? {
      label: t('capabilities.available'),
      variant: 'success',
    }
    : {
      label: state?.reason ?? 'not_checked',
      variant: 'warning',
    };
}

/**
 * @param {Array<object>} resources the preview's resources
 * @param {Translate} t
 */
export function resourceTableRows(resources, t) {
  return resources.map(resource => ({
    id: resource.id,
    resource: {
      text: resource.model ? `${resource.id} (${resource.model})` : resource.id,
    },
    capabilities: {
      text: resource.capabilities.join(', '),
    },
    kind: {
      text: `${resource.kind} / ${resource.adapter}`,
    },
    cost: {
      text: resource.cost === 'paid'
        ? t(resource.paidAuthorized ? 'capabilities.paidAuthorized' : 'capabilities.paidUnauthorized')
        : resource.cost,
    },
    limits: {
      text: t('capabilities.limitsText', {
        concurrency: resource.limits.concurrency,
        perDay: resource.limits.perDay ?? t('capabilities.noDailyLimit'),
        timeout: resource.limits.timeoutS,
      }),
    },
    credential: {
      text: resource.credentialRef ?? '-',
    },
    availability: {
      badge: availabilityBadge(resource, t),
    },
  }));
}

function whereText(row, t) {
  if (!row.workflowId) return t('capabilities.whereLayer');
  if (!row.stepId) return t('capabilities.whereWorkflow', { workflow: row.workflowId });
  return t('capabilities.whereStep', {
    workflow: row.workflowId,
    step: row.stepId,
  });
}

// The installation ceiling and the contract's effects are the base of every route, so only the layers that
// changed a value are named.
const BASE_SOURCES = new Set([
  'installation',
  'contract',
]);

function sourcesText(sources) {
  return Object.entries(sources ?? {})
    .filter(([, layer]) => layer && !BASE_SOURCES.has(layer))
    .map(([setting, layer]) => `${setting}: ${layer}`)
    .join(', ') || '-';
}

function ceilingsText(ceilings) {
  let parts = [`maxCost ${ceilings.maxCost ?? '-'}`];
  if (ceilings.allow) parts.push(`allow ${ceilings.allow.join(' ') || '-'}`);
  if (ceilings.roles) parts.push(`roles ${ceilings.roles.join(' ') || '-'}`);
  if (ceilings.effects) parts.push(`effects ${ceilings.effects.join(' ') || '-'}`);
  return parts.join('; ');
}

function pinText(row, t) {
  let parts = [];
  if (row.pin) parts.push(`${row.pin.resource}${row.pin.model ? `@${row.pin.model}` : ''}, ${t('capabilities.pinned', { layer: row.pin.layer })}`);
  if (row.override) {
    parts.push(t('capabilities.override', {
      by: row.override.approvedBy,
      reason: row.override.reason,
    }));
  }
  if (row.sources?.fallback) parts.push(t('capabilities.fallbackFrom', { layer: row.sources.fallback }));
  if (row.fallbackUsed) parts.push(t('capabilities.fallbackUsed'));
  return parts.join('; ') || '-';
}

function rejectedText(row) {
  let rejected = row.candidates.filter(candidate => !candidate.accepted).map(candidate => `${candidate.resource}: ${candidate.reasons.join(', ')}`);
  let notes = row.notes.map(note => `${note.layer} ${note.setting}: ${note.reason}`);
  return [...rejected, ...notes].join('; ') || '-';
}

/**
 * @param {Array<object>} rows the preview's rows
 * @param {Translate} t
 */
export function routeTableRows(rows, t) {
  return rows.map(row => ({
    id: `${row.workflowId ?? ''}|${row.stepId ?? ''}|${row.capability}`,
    where: {
      text: whereText(row, t),
    },
    capability: {
      text: row.capability,
    },
    resource: {
      text: row.resource ? `${row.resource}${row.model ? ` (${row.model})` : ''}` : '-',
    },
    cost: {
      text: row.cost ?? '-',
    },
    sources: {
      text: sourcesText(row.sources),
    },
    ceilings: {
      text: ceilingsText(row.ceilings ?? {}),
    },
    pin: {
      text: pinText(row, t),
    },
    rejected: {
      text: rejectedText(row),
    },
    check: {
      badge: row.allowed
        ? {
          label: t('capabilities.allowed'),
          variant: 'success',
        }
        : {
          label: row.refusal?.code ?? 'refused',
          variant: 'error',
        },
    },
  }));
}
