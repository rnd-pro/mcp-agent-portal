import { artifactFileFacts, artifactRoots, readArtifactFile } from './artifact-files.js';
import { cardArtifacts } from './card-artifacts.js';

/** @typedef {import('../../../types/artifacts.d.ts').ListedArtifact} ListedArtifact */

function byCard(records) {
  let groups = new Map();
  for (let record of Object.values(records ?? {})) {
    if (!record?.cardId) continue;
    if (groups.has(record.cardId)) groups.get(record.cardId).push(record);
    else groups.set(record.cardId, [record]);
  }
  return groups;
}

function taskOf(card, all) {
  let seen = new Set([card.id]);
  let current = card;
  for (;;) {
    let above = all[current.metadata?.rootCardId ?? current.parentCardId];
    if (!above || seen.has(above.id)) return current;
    seen.add(above.id);
    current = above;
  }
}

/**
 * The results of a card and of the cards split from it, by the records alone: no file is looked at. The records are
 * read once for all cards asked for.
 * @param {Record<string, any>} cards
 * @param {Record<string, any>} [reviewSetRecords]
 * @returns {(cardId: string) => import('../../../types/artifacts.d.ts').IndexedArtifact[]}
 */
export function createTaskArtifacts(cards, reviewSetRecords) {
  let reviewSets = byCard(reviewSetRecords);
  let byTask = new Map();
  for (let card of Object.values(cards)) {
    let { id } = taskOf(card, cards);
    if (byTask.has(id)) byTask.get(id).push(card);
    else byTask.set(id, [card]);
  }
  return cardId => (byTask.get(cardId) ?? [cards[cardId]]).flatMap(card => cardArtifacts(card, {
    reviewSets: reviewSets.get(card.id),
  }));
}

/**
 * The results of all cards, derived from the state on every call.
 * @param {{ stateGraph: any, projectRoot: string }} context
 */
export function createArtifactIndex({ stateGraph, projectRoot }) {
  let cards = () => stateGraph.get('workflowCards') ?? {};

  function recordsOf(card) {
    return {
      runs: byCard(stateGraph.get('workflowRuns')).get(card.id),
      reviewSets: byCard(stateGraph.get('reviewSets')).get(card.id),
    };
  }

  async function listed({ file, ...artifact }, card, task, roots) {
    let facts = file ? await artifactFileFacts(file, roots) : null;
    return {
      ...artifact,
      size: facts?.size ?? null,
      at: artifact.at ?? facts?.at ?? null,
      missing: Boolean(file) && !facts,
      cardTitle: card.title ?? card.id,
      projectId: card.projectId ?? null,
      taskId: task.id,
      taskTitle: task.title ?? task.id,
      taskNumber: task.metadata?.tracker?.taskNumber ?? null,
    };
  }

  /**
   * @param {{ projectId?: string|null, cardId?: string|null }} filter a card brings the cards split from it
   * @returns {Promise<ListedArtifact[]>} the newest first
   */
  async function list({ projectId = null, cardId = null }) {
    let all = cards();
    let roots = artifactRoots({ stateGraph, projectRoot });
    let runs = byCard(stateGraph.get('workflowRuns'));
    let reviewSets = byCard(stateGraph.get('reviewSets'));
    let found = Object.values(all).flatMap((card) => {
      let task = taskOf(card, all);
      if (projectId && card.projectId !== projectId) return [];
      if (cardId && card.id !== cardId && task.id !== cardId) return [];
      return cardArtifacts(card, {
        runs: runs.get(card.id),
        reviewSets: reviewSets.get(card.id),
      }).map(artifact => listed(artifact, card, task, roots));
    });
    return (await Promise.all(found)).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  }

  /**
   * @param {{ cardId: string, id: string }} input an entry of the list
   * @returns {Promise<{ name: string, bytes: Buffer }|null>}
   */
  async function read({ cardId, id }) {
    let card = Object.hasOwn(cards(), cardId) ? cards()[cardId] : null;
    let artifact = card && cardArtifacts(card, recordsOf(card)).find(item => item.id === id);
    let bytes = artifact?.file ? await readArtifactFile(artifact.file, artifactRoots({ stateGraph, projectRoot })) : null;
    return bytes ? { name: artifact.file.path.split('/').at(-1), bytes } : null;
  }

  return {
    list,
    read,
  };
}
