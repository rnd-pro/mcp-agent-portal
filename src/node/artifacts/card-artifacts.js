// The results of a card as one list, read from the records the card already has. Nothing here is stored: a result that
// leaves its record leaves the list.
import crypto from 'node:crypto';
import path from 'node:path';

import { reviewRecordLink } from '../review/review-publication.js';
import { secretHit } from '../preview-publication/preview-content.js';

/** @typedef {'file'|'preview'|'commit'|'document'|'tracker'} ArtifactKind */

/**
 * @typedef {object} CardArtifact
 * @property {string} id the same for the same result of the same card
 * @property {ArtifactKind} kind
 * @property {string|null} label null when the record holds no name: the client names it by `kind` and `role`
 * @property {string|null} role what a document is: `result` or `review`
 * @property {string} cardId
 * @property {string|null} runId the run that made it
 * @property {string|null} revision
 * @property {number|null} size bytes
 * @property {number|null} at milliseconds
 * @property {'local'|'people'|'link'} access only this Mac, people with access, or anyone with the link
 * @property {boolean} temporary it goes with the worktree
 * @property {boolean} missing the file is gone
 * @property {boolean} earlier a later delivery of the card replaced it
 * @property {string|null} link the remote address
 */

/**
 * @typedef {object} FileSource where the file of an entry is; it stays on the server
 * @property {string} dir
 * @property {string} path
 * @property {string|null} sha256
 */

/** @typedef {CardArtifact & { file?: FileSource }} IndexedArtifact */

const SHEET_SOURCE = /^google-sheets:([\w-]+)\//;

function artifactId(...parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/**
 * @param {object} card
 * @param {ArtifactKind} kind
 * @param {string[]} identity
 * @param {Partial<IndexedArtifact>} facts
 * @returns {IndexedArtifact}
 */
function entry(card, kind, identity, facts) {
  let label = facts.label && !secretHit(facts.label) ? facts.label : null;
  return {
    id: artifactId(card.id, kind, ...identity),
    kind,
    role: null,
    cardId: card.id,
    runId: null,
    revision: null,
    size: null,
    at: null,
    access: 'local',
    temporary: false,
    missing: false,
    earlier: false,
    link: null,
    ...facts,
    label,
  };
}

function keptFiles(card, delivery, runs, earlier) {
  let audit = runs.find(run => run.id === delivery.auditRunId);
  return (delivery.files ?? []).map(file => entry(card, 'file', [delivery.dir, file.path], {
    label: path.basename(file.path),
    runId: delivery.runId ?? null,
    revision: audit?.auditRevision?.artifactRevision ?? null,
    at: delivery.keptAt ?? null,
    earlier,
    file: {
      dir: delivery.dir,
      path: file.path,
      sha256: file.sha256,
    },
  }));
}

function fileArtifacts(card, runs) {
  let { outputs, worktree } = card.metadata;
  if (!outputs) return [];
  let declared = worktree?.path ? outputs.paths ?? [] : [];
  return [
    ...declared.map(name => entry(card, 'file', [worktree.path, name], {
      label: path.basename(name),
      runId: outputs.runId ?? null,
      temporary: true,
      file: {
        dir: worktree.path,
        path: name,
        sha256: outputs.passed?.files.find(file => file.path === name)?.sha256 ?? null,
      },
    })),
    ...(outputs.dir ? keptFiles(card, outputs, runs, false) : []),
    ...(outputs.earlier ?? []).toReversed().flatMap(delivery => keptFiles(card, delivery, runs, true)),
  ];
}

// A preview counts once its link was seen to open, and until its removal begins.
function previewArtifacts(card) {
  let preview = card.metadata.publication?.preview;
  let isOpen = preview?.link && preview.publishedAt > (preview.removedAt ?? 0) && !['removing', 'removed'].includes(preview.state);
  if (!isOpen) return [];
  return [entry(card, 'preview', [preview.link], {
    label: preview.title ?? preview.slug,
    revision: preview.sourceRevision ?? null,
    at: preview.publishedAt,
    access: 'link',
    link: preview.link,
  })];
}

function commitArtifacts(card) {
  let { publication } = card.metadata;
  let recorded = publication?.commits?.length ? publication.commits : publication?.commit ? [{ sha: publication.commit }] : [];
  return recorded.map(commit => entry(card, 'commit', [commit.sha], {
    label: commit.subject ?? null,
    revision: commit.sha,
    at: commit.at ?? null,
  }));
}

// Only a document the Portal has written to under the installation's allow list: its permission is known.
function documentArtifacts(card, reviewSets) {
  let { resultDocument, resultDelivery } = card.metadata;
  let documents = [];
  if (resultDocument?.documentId && resultDelivery?.status === 'delivered') {
    documents.push({
      role: 'result',
      documentId: resultDocument.documentId,
      revision: resultDelivery.revision ?? null,
      at: resultDelivery.at ?? null,
      runId: resultDelivery.runId ?? null,
    });
  }
  for (let round of reviewSets.flatMap(set => set.rounds ?? [])) {
    let { status, documentId, revision = null, at = null } = round.publication ?? {};
    if (status === 'published' && documentId) documents.push({ role: 'review', documentId, revision, at, runId: null });
  }
  let latest = new Map(documents.map(document => [`${document.role} ${document.documentId}`, document]));
  return [...latest.values()].map(({ role, documentId, revision, at, runId }) => entry(card, 'document', [role, documentId], {
    role,
    revision,
    at,
    runId,
    access: 'people',
    link: reviewRecordLink(documentId),
  }));
}

function trackerArtifacts(card) {
  let { tracker } = card.metadata;
  let spreadsheetId = SHEET_SOURCE.exec(tracker?.sourceId ?? '')?.[1];
  if (!spreadsheetId || !tracker.taskId) return [];
  return [entry(card, 'tracker', [tracker.sourceId, tracker.taskId], {
    label: tracker.taskNumber ? `#${String(tracker.taskNumber).replace(/^#/, '')}` : null,
    access: 'people',
    link: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
  })];
}

/**
 * @param {object} card
 * @param {{ runs?: object[], reviewSets?: object[] }} [records] the runs and the review sets of this card
 * @returns {IndexedArtifact[]}
 */
export function cardArtifacts(card, { runs = [], reviewSets = [] } = {}) {
  let withMetadata = { ...card, metadata: card.metadata ?? {} };
  let entries = [
    ...fileArtifacts(withMetadata, runs),
    ...previewArtifacts(withMetadata),
    ...documentArtifacts(withMetadata, reviewSets),
    ...commitArtifacts(withMetadata),
    ...trackerArtifacts(withMetadata),
  ];
  let seen = new Set();
  return entries.filter(({ id }) => !seen.has(id) && seen.add(id));
}
