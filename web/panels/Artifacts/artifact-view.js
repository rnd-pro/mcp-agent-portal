import { buildHash } from 'symbiote-ui/layout';
import { getLocalization } from 'symbiote-ui/locale';
import { tPortal } from '../../common/localization.js';
import { artifactContentUrl } from '../../services/artifacts.js';
import { formatBytes } from '../RuntimeControl/workspaces-view.js';

/** @typedef {import('../../services/artifacts.js').ListedArtifact} ListedArtifact */

export const ARTIFACT_KINDS = [
  'file',
  'preview',
  'commit',
  'document',
  'tracker',
];

const KIND_ICONS = {
  file: 'draft',
  preview: 'web',
  commit: 'commit',
  document: 'description',
  tracker: 'table_chart',
};

function cardHref(section, { cardId, projectId }) {
  return `#${buildHash(section, '', {
    ...(projectId ? {
      project: projectId,
    } : {}),
    card: cardId,
  })}`;
}

function openHref(artifact) {
  if (artifact.missing) return '';
  if (artifact.kind === 'file') return artifactContentUrl(artifact);
  return artifact.kind === 'commit' ? cardHref('changes', artifact) : artifact.link;
}

function timeText(at) {
  return at ? new Intl.DateTimeFormat(getLocalization().locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(at) : '';
}

function sizeText(bytes) {
  if (bytes === null) return '';
  return bytes < 1024 ? `${bytes} B` : formatBytes(bytes);
}

/**
 * @param {{ taskNumber: string|null, taskTitle: string }} task
 * @returns {string}
 */
export function taskLabel({ taskNumber, taskTitle }) {
  return taskNumber ? `#${taskNumber.replace(/^#/, '')} ${taskTitle}` : taskTitle;
}

/**
 * @param {ListedArtifact} artifact
 * @returns {object} the texts and addresses of one row
 */
export function artifactRow(artifact) {
  let { kind, role, access, runId, revision, cardId, cardTitle, taskId } = artifact;
  let href = openHref(artifact);
  let kindText = tPortal(`artifacts.${role ? `role.${role}` : `kind.${kind}`}`);
  return {
    icon: KIND_ICONS[kind],
    label: artifact.label ?? kindText,
    href,
    plainLabel: href ? '' : artifact.label ?? kindText,
    target: href.startsWith('#') ? '_self' : '_blank',
    downloadHref: kind === 'file' && href ? `${href}&download=1` : '',
    temporary: artifact.temporary,
    missing: artifact.missing,
    earlier: artifact.earlier,
    facts: [
      kindText,
      sizeText(artifact.size),
      timeText(artifact.at),
      access && tPortal(`artifacts.access.${access}`),
      runId && tPortal('artifacts.run', {
        id: runId,
      }),
      revision && tPortal('artifacts.revision', {
        id: revision.slice(0, 12),
      }),
    ].filter(Boolean).join(' · '),
    cardHref: cardHref('workflow-board', artifact),
    cardText: cardId === taskId ? taskLabel(artifact) : `${taskLabel(artifact)} / ${cardTitle}`,
  };
}
