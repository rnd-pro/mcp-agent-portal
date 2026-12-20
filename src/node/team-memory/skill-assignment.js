// Skill assignment of a run, decided before dispatch: the skills whose bodies its context must carry and the
// reason of each. It is a rule over Team Memory catalog metadata and the delegation, not a model call:
// mandatory skills come from the stage's board automation and from activation rules that match the task;
// selected skills are the orchestrator's choice from the catalog it was shown.

/**
 * @typedef {object} SkillChoice
 * @property {string} name
 * @property {'stage'|'activation'|'orchestrator'} source
 * @property {string} reason
 */

/**
 * @typedef {object} SelectedSkill
 * @property {string} name
 * @property {string|null} reason
 */

/**
 * @typedef {object} SkillAssignment
 * @property {SkillChoice[]} mandatory
 * @property {SkillChoice[]} selected
 * @property {string|null} emptyReason why nothing was selected, null when a skill was selected
 */

/**
 * The skill name of a Team Memory path: the folder of a SKILL.md, or the file name without .md.
 * @param {string} sourcePath
 * @returns {string}
 */
export function skillName(sourcePath) {
  let match = sourcePath.match(/([^/]+)\/SKILL\.md$/) ?? sourcePath.match(/([^/]+)\.md$/);
  return match?.[1] ?? sourcePath;
}

/**
 * A selection item is a skill name, optionally followed by the reason after a colon:
 * `review: checks the diff against the acceptance criteria`. Skill names have no colon.
 * @param {unknown} values
 * @returns {SelectedSkill[]}
 */
export function parseSelectedSkills(values) {
  let items = Array.isArray(values) ? values : [];
  return items
    .map(item => String(item ?? '').trim())
    .filter(Boolean)
    .map((item) => {
      let at = item.indexOf(':');
      return at < 0 ? {
        name: item,
        reason: null,
      } : {
        name: item.slice(0, at).trim(),
        reason: item.slice(at + 1).trim() || null,
      };
    })
    .filter(item => item.name);
}

/**
 * The orchestrator's choices stored on a card per stage column, each `name: reason` as in selected_skills. An empty
 * list clears its stage.
 * @param {unknown} value
 * @returns {Record<string, string[]>}
 */
export function normalizeSkillSelections(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('skillSelections must be an object keyed by stage column id, each value a list of "name: reason" items.');
  }
  return Object.fromEntries(Object.entries(value).map(([columnId, items]) => {
    if (!Array.isArray(items)) throw new Error(`skillSelections.${columnId} must be a list of "name: reason" items.`);
    return [
      columnId,
      parseSelectedSkills(items).map(item => (item.reason ? `${item.name}: ${item.reason}` : item.name)),
    ];
  }));
}

/**
 * @param {Record<string, string[]>} stored
 * @param {Record<string, string[]>} patch
 * @returns {Record<string, string[]>}
 */
export function mergeSkillSelections(stored, patch) {
  let merged = {
    ...stored,
    ...patch,
  };
  return Object.fromEntries(Object.entries(merged).filter(([, items]) => items.length));
}

/**
 * @param {{ skillSelections?: Record<string, string[]> }|null|undefined} metadata card metadata
 * @param {string} columnId
 * @returns {string[]}
 */
export function storedSkillSelections(metadata, columnId) {
  return metadata?.skillSelections?.[columnId] ?? [];
}

function unique(choices) {
  let seen = new Set();
  return choices.filter((choice) => {
    if (seen.has(choice.name)) return false;
    seen.add(choice.name);
    return true;
  });
}

function emptyReasonOf({ role, stage, orchestrator, catalogAvailable, hasMandatory }) {
  if (!catalogAvailable) return 'Team Memory is not configured, so no skill was assigned';
  if (orchestrator) return `the ${stage ?? 'orchestrating'} run of ${role ?? 'the default role'} assigns skills to its delegations and selects none for itself`;
  if (hasMandatory) return `stage ${stage ?? 'none'} is covered by its mandatory skills, and the orchestrator selected no others`;
  return `no skill was selected for ${role ?? 'default'}, stage ${stage ?? 'none'}: the orchestrator named none and no activation rule matched`;
}

/**
 * @param {object} input
 * @param {string|null} input.role
 * @param {string|null} input.stage
 * @param {boolean} input.orchestrator
 * @param {boolean} input.catalogAvailable
 * @param {string[]} input.stageSkills board automation of the stage
 * @param {SelectedSkill[]} input.selected the orchestrator's choice for this run
 * @param {string[]} input.activated skills whose activation rules match the task
 * @returns {SkillAssignment}
 */
export function assignSkills({ role, stage, orchestrator, catalogAvailable, stageSkills, selected, activated }) {
  let mandatory = unique([
    ...stageSkills.map(name => ({
      name,
      source: 'stage',
      reason: `column automation of stage ${stage ?? 'none'}`,
    })),
    ...activated.map(name => ({
      name,
      source: 'activation',
      reason: 'activation rules match the task',
    })),
  ]);
  let chosen = unique(selected.map(item => ({
    name: item.name,
    source: 'orchestrator',
    reason: item.reason ?? `selected by the orchestrator for stage ${stage ?? 'none'}`,
  })))
    .filter(choice => !mandatory.some(item => item.name === choice.name));
  return {
    mandatory,
    selected: chosen,
    emptyReason: chosen.length ? null : emptyReasonOf({
      role,
      stage,
      orchestrator,
      catalogAvailable,
      hasMandatory: mandatory.length > 0,
    }),
  };
}

/**
 * One optional skill in the orchestrator's catalog: its name, id and revision, description, activation rules and
 * prerequisites, with its document link.
 * @param {{ name: string, id: string|null, revision: string|null, description: string, activation: Record<string, string[]>|null, prerequisites: string[], link: string }} item
 * @returns {string}
 */
export function catalogLine(item) {
  let activation = Object.entries(item.activation ?? {})
    .map(([key, values]) => `${key} ${values.join(' | ')}`)
    .join('; ') || 'none';
  let prerequisites = item.prerequisites.join(', ') || 'none';
  let identity = [
    item.id ? `id ${item.id}` : null,
    `revision ${item.revision ?? 'unknown'}`,
  ].filter(Boolean).join(', ');
  return `  - ${item.name} (${identity}): ${item.description}. Activation: ${activation}. Prerequisites: ${prerequisites}. ${item.link}`;
}
