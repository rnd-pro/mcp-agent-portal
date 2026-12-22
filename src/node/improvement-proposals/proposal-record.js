import crypto from 'node:crypto';
import { googleIdsIn } from '../google-workspace/agent-scope.js';

/**
 * @typedef {'open'|'deferred'|'rejected'|'approved'|'done'|'needs_review'} ProposalState
 * @typedef {{type: 'card'|'run'|'task'|'commit'|'url'|'reflection', ref: string, note: string|null, at: number, by: string}} ProposalEvidence
 * @typedef {{cardId: string, projectId: string, revision: number, status: 'reserved'|'created'|'done'|'failed',
 *   approvedBy: string, approvedAt: number, settledAt: number|null, reason: string|null}} ProposalTask
 * @typedef {{at: number, by: string, action: string, revision: number, detail: string|null,
 *   taskId?: string, before?: Record<string, any>}} ProposalHistoryEntry
 * @typedef {{kind: 'problem'|'pattern', projectId: string|null, finding: string, proposedChange: string,
 *   expectedBenefit: string|null, acceptanceCriteria: string[]}} ProposalContent
 * @typedef {ProposalContent & {id: string, keys: string[], evidence: ProposalEvidence[], repeats: number,
 *   state: ProposalState, revision: number, tasks: ProposalTask[], history: ProposalHistoryEntry[],
 *   createdAt: number, updatedAt: number}} Proposal
 */

const KINDS = [
  'problem',
  'pattern',
];
const TEXT_LIMIT = 4000;
const CRITERIA_LIMIT = 20;
const EVIDENCE_LIMIT = 100;
const GRAPH_SOURCES = {
  card: 'workflowCards',
  run: 'workflowRuns',
  task: 'tasks',
};
export const CONTENT_FIELDS = [
  'kind',
  'projectId',
  'finding',
  'proposedChange',
  'expectedBenefit',
  'acceptanceCriteria',
];

/** The states whose content may still change: an approved item is locked. */
export const EDITABLE_STATES = [
  'open',
  'deferred',
  'needs_review',
];

// The owner's decisions besides approval: the states each one applies to and the state it leads to.
export const DECISIONS = {
  defer: {
    from: [
      'open',
      'needs_review',
    ],
    to: 'deferred',
  },
  reject: {
    from: [
      'open',
      'deferred',
      'needs_review',
    ],
    to: 'rejected',
  },
  reopen: {
    from: [
      'deferred',
      'rejected',
      'done',
    ],
    to: 'open',
  },
};

/** A refusal with a stable code: the view shows its own text for it. */
export class ProposalRefusal extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function text(value, field, required = false) {
  let result = String(value ?? '').trim();
  if (!result && required) throw new ProposalRefusal('content_required', `A proposal needs ${field}.`);
  if (result.length > TEXT_LIMIT) throw new ProposalRefusal('text_too_long', `${field} is longer than ${TEXT_LIMIT} characters.`);
  return result || null;
}

/**
 * The checked content of a proposal. Links to Google files are refused: approved text becomes a task card, and
 * a file link on a card widens the access of its runs.
 * @param {Record<string, any>} input
 * @returns {ProposalContent}
 */
export function proposalContent(input) {
  if (!KINDS.includes(input.kind)) throw new ProposalRefusal('invalid_kind', 'A proposal is a problem or a pattern.');
  let criteria = input.acceptanceCriteria ?? [];
  if (!Array.isArray(criteria) || criteria.length > CRITERIA_LIMIT) {
    throw new ProposalRefusal('invalid_criteria', `Acceptance criteria are a list of up to ${CRITERIA_LIMIT} texts.`);
  }
  let content = {
    kind: input.kind,
    projectId: text(input.projectId, 'project'),
    finding: text(input.finding, 'finding', true),
    proposedChange: text(input.proposedChange, 'proposed change', true),
    expectedBenefit: text(input.expectedBenefit, 'expected benefit'),
    acceptanceCriteria: criteria.map(item => text(item, 'acceptance criterion')).filter(Boolean),
  };
  if (googleIdsIn(JSON.stringify(content)).length) {
    throw new ProposalRefusal('google_link', 'Name a Google file as evidence, not in the text of a proposal.');
  }
  return content;
}

// The reflection notes of a project orchestrator live in Team Memory under its project; MAIN names the project.
function normalizedSource(graph, input, main) {
  let type = String(input?.type ?? '');
  let ref = String(input?.ref ?? '').trim();
  let collection = Object.hasOwn(GRAPH_SOURCES, type) ? GRAPH_SOURCES[type] : null;
  let known = type === 'reflection' ? main && Object.hasOwn(graph.get('projects') ?? {}, ref) : collection
    ? /^[\w.:-]{1,200}$/.test(ref) && Object.hasOwn(graph.get(collection) ?? {}, ref)
    : type === 'commit' ? /^[0-9a-f]{7,40}$/i.test(ref)
      : type === 'url' && ref.length <= 2000 && /^https?:$/.test(URL.canParse(ref) ? new URL(ref).protocol : '');
  if (!known) throw new ProposalRefusal('invalid_source', `Not a checkable source: ${type || 'unknown'} ${ref}`.trim());
  return {
    type,
    ref,
    note: text(input.note, 'source note'),
  };
}

/**
 * The given sources that the item does not hold yet.
 * @param {{get: (path: string) => any}} graph
 * @param {Record<string, any>[]} sources
 * @param {{held?: ProposalEvidence[], at: number, by: string, main?: boolean}} context
 * @returns {ProposalEvidence[]}
 */
export function newEvidence(graph, sources, { held = [], at, by, main = false }) {
  if (!Array.isArray(sources) || !sources.length) {
    throw new ProposalRefusal('source_required', 'A proposal needs at least one checkable source.');
  }
  let seen = new Set(held.map(item => `${item.type}:${item.ref}`));
  let added = [];
  for (let source of sources.map(item => normalizedSource(graph, item, main))) {
    let key = `${source.type}:${source.ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    added.push({
      ...source,
      at,
      by,
    });
  }
  if (held.length + added.length > EVIDENCE_LIMIT) {
    throw new ProposalRefusal('evidence_limit', `A proposal holds up to ${EVIDENCE_LIMIT} sources.`);
  }
  return added;
}

/**
 * The identity of a finding in its project: case, punctuation and spacing do not make a new one.
 * @param {string|null} projectId
 * @param {string} finding
 * @returns {string}
 */
export function findingKey(projectId, finding) {
  let words = finding.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return crypto.createHash('sha256').update(JSON.stringify([projectId, words || finding])).digest('hex').slice(0, 32);
}

/**
 * The task card input of an approved revision.
 * @param {Proposal} item
 * @param {ProposalTask} task
 * @returns {Record<string, any>}
 */
export function taskCardInput(item, task) {
  let sources = item.evidence.filter(source => source.type !== 'url').map(source => `- ${source.type} ${source.ref}`);
  let title = item.proposedChange.split('\n')[0];
  return {
    id: task.cardId,
    projectId: task.projectId,
    title: title.length > 120 ? `${title.slice(0, 119)}…` : title,
    kind: 'task',
    owner: 'orchestrator',
    body: [
      `Finding: ${item.finding}`,
      `Proposed change: ${item.proposedChange}`,
      item.expectedBenefit ? `Expected benefit: ${item.expectedBenefit}` : null,
      sources.length ? `Sources:\n${sources.join('\n')}` : null,
    ].filter(Boolean).join('\n\n'),
    acceptanceCriteria: item.acceptanceCriteria,
    metadata: {
      proposal: {
        id: item.id,
        revision: task.revision,
      },
    },
  };
}
