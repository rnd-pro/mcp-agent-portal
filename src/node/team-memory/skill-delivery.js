// Delivery inputs of a run's skills that are not Team Memory catalog lookups: the body budget shared by the
// documents a run injects, and the local skills directory of an installation whose Team Memory is not in
// Google Workspace (the same directory the Agent Pool resolves stage skills from).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { parseMarkdownFrontmatter } from '../agents/frontmatter.js';
import { readInOrder } from './document-reads.js';
import { documentLink } from './metadata-catalog.js';
import { skillName } from './skill-assignment.js';

/**
 * @typedef {object} ReceivedSkill
 * @property {string} name
 * @property {'stage'|'activation'|'orchestrator'|'agent-definition'|'reference'} source
 * @property {string|null} reason
 * @property {'body'|'linked'|'pool'} status body injected, link injected, or passed to the Agent Pool to resolve
 */

/**
 * @typedef {object} LocalSkill
 * @property {string} path Team Memory source path, `skills/...`
 * @property {string} file absolute file in the local skills directory
 */

/**
 * @typedef {object} BodyBudget
 * @property {number} left characters still available for injected document bodies
 */

/**
 * Takes the text from the budget when it fits. A document that does not fit is linked instead.
 * @param {BodyBudget} budget
 * @param {string} text
 * @returns {boolean}
 */
export function takeBudget(budget, text) {
  if (text.length > budget.left) return false;
  budget.left -= text.length;
  return true;
}

/**
 * @param {{ skillsRoot?: string|null, teamMemoryRoot?: string|null }} roots
 * @returns {string|null}
 */
export function localSkillsRoot({ skillsRoot = null, teamMemoryRoot = null }) {
  if (skillsRoot) return skillsRoot;
  return teamMemoryRoot ? path.join(teamMemoryRoot, 'skills') : null;
}

function scanSkills(root, relative, index) {
  for (let entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    let entryPath = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) {
      scanSkills(root, entryPath, index);
      continue;
    }
    if (!entry.name.endsWith('.md')) continue;
    let text = fs.readFileSync(path.join(root, entryPath), 'utf8');
    let name = (text.trim() ? parseMarkdownFrontmatter(text)?.meta?.name : null) || skillName(entryPath);
    index.set(String(name), {
      path: `skills/${entryPath}`,
      file: path.join(root, entryPath),
    });
  }
  return index;
}

/**
 * Skill names of a local skills directory, each with its Team Memory path and file. A missing directory holds no
 * skills.
 * @param {string|null} root
 * @returns {Map<string, LocalSkill>|null} null when no local skills root is configured
 */
export function localSkillIndex(root) {
  if (!root) return null;
  if (!fs.existsSync(root)) return new Map();
  return scanSkills(root, '', new Map());
}

/**
 * Bodies of the run's mandatory and selected skills read from the local skills directory. They are outside the body
 * budget, so each one is injected in full.
 * @param {{ choices: Array<{ name: string, source: ReceivedSkill['source'], reason: string|null }>, index: Map<string, LocalSkill> }} input
 * @returns {{ parts: string[], paths: string[], received: ReceivedSkill[] }}
 */
export function localSkillBodies({ choices, index }) {
  let result = {
    parts: [],
    paths: [],
    received: [],
  };
  for (let choice of choices) {
    let entry = index.get(choice.name);
    let text = fs.readFileSync(entry.file, 'utf8').trim();
    result.parts.push(section(`${entry.path} (local)`, text));
    result.paths.push(entry.path);
    result.received.push({
      name: choice.name,
      source: choice.source,
      reason: choice.reason,
      status: 'body',
    });
  }
  return result;
}

function listOf(value) {
  return Array.isArray(value) ? value.map(item => String(item ?? '').trim()).filter(Boolean) : [];
}

function frontmatterOf(file) {
  let text = fs.readFileSync(file, 'utf8');
  return text.trim() ? parseMarkdownFrontmatter(text)?.meta ?? {} : {};
}

/**
 * The skills a role's agent definition names, read from the local Team Memory. Agent Pool injects them itself.
 * @param {string|null} teamMemoryRoot
 * @param {string|null} role
 * @returns {string[]}
 */
export function localAgentSkills(teamMemoryRoot, role) {
  if (!teamMemoryRoot || !role) return [];
  let file = path.join(teamMemoryRoot, 'agents', `${role}.md`);
  if (!fs.existsSync(file)) return [];
  return listOf(frontmatterOf(file).skills);
}

/**
 * The documents a local skill refers to in its frontmatter (related skills and contexts) that the run does not
 * inject already. Each one takes the body budget or is linked, as in the cloud path.
 * @param {{ teamMemoryRoot: string|null, index: Map<string, LocalSkill>, choices: Array<{ name: string }>, budget: BodyBudget }} input
 * @returns {{ parts: string[], loaded: string[], linked: string[], received: ReceivedSkill[] }}
 */
export function localReferenceDocuments({ teamMemoryRoot, index, choices, budget }) {
  let chosen = new Set(choices.map(choice => choice.name));
  let seen = new Set();
  let result = {
    parts: [],
    loaded: [],
    linked: [],
    received: [],
  };
  for (let choice of choices) {
    let meta = frontmatterOf(index.get(choice.name).file);
    for (let reference of [...listOf(meta.related_skills), ...listOf(meta.related_contexts)]) {
      let isSkill = reference.startsWith('skills/');
      let name = isSkill ? skillName(reference) : null;
      if (seen.has(reference) || (isSkill && chosen.has(name))) continue;
      let file = isSkill ? index.get(name)?.file : (teamMemoryRoot ? path.join(teamMemoryRoot, reference) : null);
      if (!file || !fs.existsSync(file)) continue;
      seen.add(reference);
      let text = fs.readFileSync(file, 'utf8').trim();
      let fits = takeBudget(budget, text);
      if (fits) {
        result.parts.push(section(`${reference} (local)`, text));
        result.loaded.push(reference);
      } else {
        result.linked.push(reference);
      }
      if (isSkill) {
        result.received.push({
          name,
          source: 'reference',
          reason: `referenced by ${choice.name}`,
          status: fits ? 'body' : 'linked',
        });
      }
    }
  }
  return result;
}

export function section(title, body) {
  return `[TEAM MEMORY ${title}]\n${body.trim()}\n[/TEAM MEMORY]`;
}

/**
 * A skill the run cannot receive refuses it before anything starts: a mandatory one first, then a selected one.
 * @param {import('./skill-assignment.js').SkillAssignment} assignment
 * @param {(name: string) => boolean} isAvailable
 * @returns {{ reason: string, message: string }|null}
 */
export function unavailableSkillRefusal(assignment, isAvailable) {
  let mandatory = assignment.mandatory.find(choice => !isAvailable(choice.name));
  if (mandatory) {
    return {
      reason: 'mandatory_skill_missing',
      message: `Mandatory skill "${mandatory.name}" (${mandatory.reason}) is not in Team Memory, so the run cannot receive it. Nothing was started; add the skill to Team Memory or remove it from the stage, then retry.`,
    };
  }
  let selected = assignment.selected.find(choice => !isAvailable(choice.name));
  if (selected) {
    return {
      reason: 'selected_skill_missing',
      message: `The orchestrator selected skill "${selected.name}", which is not in Team Memory. Nothing was started; select a skill that the run context lists, then retry.`,
    };
  }
  return null;
}

/**
 * A mandatory skill that the run does not receive refuses the run.
 * @param {import('./skill-assignment.js').SkillAssignment} assignment
 * @param {ReceivedSkill[]} received
 * @returns {{ reason: string, message: string }|null}
 */
export function undeliveredSkillRefusal(assignment, received) {
  let choice = assignment.mandatory.find(item => !received.some(entry => entry.name === item.name));
  if (!choice) return null;
  return {
    reason: 'mandatory_skill_missing',
    message: `Mandatory skill "${choice.name}" (${choice.reason}) did not reach the run context. Nothing was started; check the skill in Team Memory, then retry.`,
  };
}

/**
 * The skills and workflows of the given paths that the run does not already have, as an orchestrator is shown them.
 * @param {{ paths: string[], entries: object[], catalog?: Map<string, string>|null, assignedNames: string[] }} input with
 *   the entry point's catalog, a path without metadata is listed too
 * @returns {object[]}
 */
export function optionalSkills({ paths, entries, catalog = null, assignedNames }) {
  let seen = new Set(assignedNames);
  let byPath = new Map(entries.map(entry => [
    entry.path,
    entry,
  ]));
  let optional = [];
  for (let related of paths) {
    let target = byPath.get(related);
    let documentId = target?.documentId ?? catalog?.get(related);
    if (!documentId || seen.has(skillName(related))) continue;
    seen.add(skillName(related));
    optional.push({
      name: skillName(related),
      id: target?.id ?? null,
      path: related,
      revision: null,
      description: target?.description || 'no description in the metadata catalog',
      activation: target?.activation ?? null,
      prerequisites: [
        ...(target?.relatedSkills ?? []),
        ...(target?.relatedContexts ?? []),
      ],
      link: documentLink(documentId),
    });
  }
  return optional;
}

/**
 * @param {import('./skill-assignment.js').SkillAssignment} assignment
 * @returns {string[]} names of the mandatory and selected skills
 */
export function assignedNames(assignment) {
  return [
    ...assignment.mandatory,
    ...assignment.selected,
  ].map(choice => choice.name);
}

/**
 * @param {{ revisionByPath: (path: string) => Promise<string|null> }} session
 * @param {object[]} items optional skills
 * @param {(item: object) => boolean} isRequired whether an unreadable revision of the item stops the preparation
 * @returns {Promise<object[]>} the items with their current document revisions, null when it cannot be read
 */
export function withRevisions(session, items, isRequired) {
  return readInOrder(items, async item => ({
    ...item,
    revision: await session.revisionByPath(item.path).catch((error) => {
      if (isRequired(item)) throw error;
      return null;
    }),
  }));
}

/**
 * The local skills an orchestrator is shown when no Team Memory catalog is available: each skill the run does not
 * already have, with the same metadata as a cloud catalog entry, its revision from the file content.
 * @param {{ index: Map<string, LocalSkill>, assignedNames: string[] }} input
 * @returns {object[]}
 */
export function localSkillCatalog({ index, assignedNames }) {
  let assigned = new Set(assignedNames);
  return [...index]
    .filter(([name]) => !assigned.has(name))
    .map(([name, entry]) => {
      let text = fs.readFileSync(entry.file, 'utf8');
      let meta = text.trim() ? parseMarkdownFrontmatter(text)?.meta ?? {} : {};
      let activation = meta.activation && typeof meta.activation === 'object' ? meta.activation : null;
      return {
        name,
        id: meta.id ? String(meta.id) : null,
        path: entry.path,
        revision: createHash('sha256').update(text).digest('hex').slice(0, 12),
        description: String(meta.description ?? ''),
        activation: activation && Object.fromEntries(Object.entries(activation).map(([key, values]) => [
          key,
          listOf(values),
        ])),
        prerequisites: [
          ...listOf(meta.related_skills),
          ...listOf(meta.related_contexts),
        ],
        link: entry.path,
      };
    });
}

/**
 * The documents a delivered skill refers to in its metadata (related skills and contexts) that the run does not
 * inject as bodies already. Each one takes the body budget or is linked.
 * @param {{ session: object, catalog: Map<string, string>, entries: object[], choices: Array<{ name: string }>, delivered: Set<string>, lookup: (name: string) => string|null, budget: import('./skill-delivery.js').BodyBudget }} input
 * @returns {Promise<{ parts: string[], loaded: string[], linked: string[], linkedContexts: object[], received: ReceivedSkill[] }>}
 *   linkedContexts are the documents of the linked references that are no skills
 */
export async function referenceDocuments({ session, catalog, entries, choices, delivered, lookup, budget }) {
  let chosen = new Set([
    ...choices.map(choice => choice.name),
    ...delivered,
  ]);
  let result = {
    parts: [],
    loaded: [],
    linked: [],
    linkedContexts: [],
    received: [],
  };
  for (let choice of choices) {
    let owner = entries.find(entry => entry.path === lookup(choice.name));
    for (let reference of [...(owner?.relatedSkills ?? []), ...(owner?.relatedContexts ?? [])]) {
      let isSkill = reference.startsWith('skills/');
      if (!catalog.has(reference) || result.loaded.includes(reference) || result.linked.includes(reference)) continue;
      if (isSkill && chosen.has(skillName(reference))) continue;
      let document = await session.documentByPath(reference);
      let fits = takeBudget(budget, document.text);
      if (fits) {
        result.parts.push(section(`${reference} rev ${document.revision ?? 'unknown'} (${document.link})`, document.text));
        result.loaded.push(reference);
      } else {
        result.linked.push(reference);
        if (!isSkill) result.linkedContexts.push(document);
      }
      if (isSkill) {
        result.received.push({
          name: skillName(reference),
          source: 'reference',
          reason: `referenced by ${choice.name}`,
          status: fits ? 'body' : 'linked',
        });
      }
    }
  }
  return result;
}
