// The consultation settings of one entry of the resource editor's draft: a layer's own `consultations`
// (global or one project) or one of its role and stage entries. What an entry inherits is resolved with
// Agent Pool's own consultation rules, so the editor shows the values the launch would use. No DOM here.
import {
  CONSULTATION_MODES,
  CONSULTATION_RESOURCES,
  builtInConsultations,
  mergeConsultations,
  projectConsultations,
  resolveConsultation,
} from '../../../packages/agent-pool-mcp/src/runner/consultation-modes.js';
import { child, layerProjectId, layerTarget, pruneEmpty, setOrDelete } from './resource-policy-draft.js';

export { CONSULTATION_MODES, CONSULTATION_RESOURCES };

const ENTRY_GROUPS = {
  stage: 'stages',
  role: 'roles',
};

/**
 * @param {string} scope `''` for the layer itself, `stage:<name>` or `role:<slug>`
 * @returns {{group: string|null, name: string|null}}
 */
export function parseConsultationScope(scope) {
  let [kind, ...rest] = String(scope || '').split(':');
  let group = ENTRY_GROUPS[kind] ?? null;
  return {
    group,
    name: group ? rest.join(':') : null,
  };
}

/**
 * @param {string} kind `stage` or `role`
 * @param {string} name
 */
export function consultationScopeOf(kind, name) {
  return `${kind}:${name}`;
}

function entryOf(modelRouting, layer, scope, create = false) {
  let target = layerTarget(modelRouting, layer, create);
  let consultations = create ? child(target, 'consultations') : target.consultations ?? {};
  let { group, name } = parseConsultationScope(scope);
  if (!group) return consultations;
  if (!create) return consultations[group]?.[name] ?? {};
  return child(child(consultations, group), name);
}

// The policy as Agent Pool reads it from a document (global merged over the built-in, project layers as is).
function policyOf(modelRouting) {
  let projects = {};
  for (let [id, layer] of Object.entries(modelRouting.projects ?? {})) {
    projects[id] = {
      consultations: projectConsultations(layer?.consultations),
    };
  }
  return {
    consultations: mergeConsultations(builtInConsultations(), modelRouting.consultations),
    projects,
  };
}

function resolveContext(layer, scope) {
  let { group, name } = parseConsultationScope(scope);
  return {
    projectId: layerProjectId(layer),
    role: group === 'roles' ? name : null,
    stage: group === 'stages' ? name : null,
  };
}

/**
 * The entry's own values and what it inherits when a value is left empty.
 *
 * @param {object} modelRouting draft `modelRouting`
 * @param {string} layer `global` or `project:<id>`
 * @param {string} scope
 * @returns {{own: {enabled: boolean|null, mode: string, modes: string[]|null, resources: string[]|null},
 *   inherited: {enabled: boolean, mode: string|null, modes: string[], resources: string[]}}}
 */
export function consultationEntry(modelRouting, layer, scope) {
  let entry = entryOf(modelRouting, layer, scope);
  // Without the entry's own values, the same resolution gives what the entry inherits.
  let bare = structuredClone(modelRouting);
  let bareEntry = entryOf(bare, layer, scope, true);
  for (let key of ['enabled', 'mode', 'modes', 'resources']) delete bareEntry[key];
  let resolved = resolveConsultation(policyOf(bare), resolveContext(layer, scope));
  return {
    own: {
      enabled: typeof entry.enabled === 'boolean' ? entry.enabled : null,
      mode: entry.mode ?? '',
      modes: Array.isArray(entry.modes) ? entry.modes : null,
      resources: Array.isArray(entry.resources) ? entry.resources : null,
    },
    inherited: {
      enabled: resolved.ok || resolved.reason !== 'consultations_disabled',
      mode: resolved.ok ? resolved.mode : null,
      modes: resolved.ok ? resolved.allowed.modes : [],
      resources: resolved.ok ? resolved.allowed.resources : [],
    },
  };
}

const ENTRY_EDITS = {
  enabled: (entry, value) => setOrDelete(entry, 'enabled', value === '' ? '' : value === 'on'),
  mode: (entry, value) => setOrDelete(entry, 'mode', value),
  modes: (entry, value) => {
    setOrDelete(entry, 'modes', value);
    // The layer's default mode must stay one of its own modes (the policy validation refuses it otherwise).
    if (Array.isArray(value) && entry.mode && !value.includes(entry.mode)) delete entry.mode;
  },
  resources: (entry, value) => setOrDelete(entry, 'resources', value),
};

/**
 * Write one consultation field of an entry into the draft (mutates it). An empty value or a null list
 * removes the entry's own value, so it inherits again.
 *
 * @param {object} modelRouting
 * @param {string} layer
 * @param {{key: string, field: string, value: string|string[]|null}} edit `key` is the scope
 */
export function applyConsultationEdit(modelRouting, layer, edit) {
  let handler = ENTRY_EDITS[edit.field];
  if (!handler) return;
  let target = layerTarget(modelRouting, layer, true);
  handler(entryOf(modelRouting, layer, edit.key, true), edit.value);
  let { group, name } = parseConsultationScope(edit.key);
  if (group) {
    pruneEmpty(target, ['consultations', group, name]);
    pruneEmpty(target, ['consultations', group]);
  }
  pruneEmpty(target, ['consultations']);
  let projectId = layerProjectId(layer);
  if (projectId) {
    pruneEmpty(modelRouting, ['projects', projectId]);
    pruneEmpty(modelRouting, ['projects']);
  }
}

/**
 * The scopes of a layer the editor offers: the layer itself, each stage and each role.
 *
 * @param {object} modelRouting
 * @param {string} layer
 * @param {string[]} stages
 * @param {string[]} roles
 * @returns {string[]}
 */
export function consultationScopes(modelRouting, layer, stages, roles) {
  let consultations = layerTarget(modelRouting, layer).consultations ?? {};
  let stageNames = new Set([...stages, ...Object.keys(consultations.stages ?? {})]);
  let roleNames = new Set([...roles, ...Object.keys(consultations.roles ?? {})]);
  return [
    '',
    ...[...stageNames].map(name => consultationScopeOf('stage', name)),
    ...[...roleNames].sort().map(name => consultationScopeOf('role', name)),
  ];
}

/**
 * The preview table text of one stage's consultation.
 *
 * @param {{mode?: string, modes?: string[], resources?: string[], refused?: string}|null|undefined} consultation
 * @param {(key: string, params?: object) => string} t
 * @returns {string}
 */
export function consultationPreviewText(consultation, t) {
  if (!consultation) return '-';
  if (consultation.refused) return consultation.refused;
  // A full list reads "all", so the narrow preview column shows what an entry narrows.
  let listText = (items, every) => {
    if (!items?.length) return '-';
    return every.every(item => items.includes(item)) ? t('policy.consultations.all') : items.join(', ');
  };
  return t('policy.consultations.previewValue', {
    mode: consultation.mode,
    modes: listText(consultation.modes, CONSULTATION_MODES),
    resources: listText(consultation.resources, CONSULTATION_RESOURCES),
  });
}
