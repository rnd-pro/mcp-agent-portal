/**
 * Approval, selection and start attempts of interface themes, kept outside the packages in the gallery folder:
 * - `approvals.json` (mode 0600): per theme id the package digest and file digests the owner approved;
 * - `selection.json` (mode 0600): the selected theme, the open start attempt and the last start notice.
 * A theme is never approved or selected automatically. Writes are atomic; nothing is created by a read.
 *
 * Attempt rule: a page begins an attempt before it imports the theme and confirms it once the theme mounted.
 * One attempt is open at a time. Only the page that owns an attempt id can confirm it or abandon it; a page
 * that does not own it changes nothing. A new server process treats an open attempt as unfinished: it selects
 * nothing and shows the standard interface with a notice until the owner selects the theme again.
 * "Return to standard" is the owner's explicit action and always clears the selection and any open attempt.
 *
 * Limit: approval is a review gate, not a sandbox (see interface-themes.js).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../ops/file-lock.js';
import { inspectPackage, isThemeId, REASON_TEXT } from './interface-themes.js';

const APPROVALS_FILE = 'approvals.json';
const SELECTION_FILE = 'selection.json';
const PRIVATE_FILE = { mode: 0o600, dirMode: 0o700 };

/**
 * A damaged state file is kept under a unique name and the fallback is used: an unreadable approvals file
 * approves nothing, an unreadable selection selects nothing, so the way back to the standard interface works.
 * @param {string} galleryDir
 * @param {string} name
 * @param {unknown} fallback
 * @returns {any}
 */
function readStateFile(galleryDir, name, fallback) {
  let file = path.join(galleryDir, name);
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    let aside = `${file}.damaged-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    fs.renameSync(file, aside);
    return fallback;
  }
}

/**
 * @param {string} galleryDir
 * @returns {Record<string, { packageDigest: string, files: Record<string, string>, approvedAt: string }>}
 */
export function readApprovals(galleryDir) {
  return readStateFile(galleryDir, APPROVALS_FILE, {});
}

/**
 * @param {string} galleryDir
 * @returns {{ selected: { themeId: string, packageDigest: string } | null, attempt: { id: string, themeId: string, packageDigest: string, startedAt: string } | null, notice: { reason: string, themeId: string } | null }}
 */
export function readSelection(galleryDir) {
  let stored = readStateFile(galleryDir, SELECTION_FILE, {});
  return {
    selected: stored.selected ?? null,
    attempt: stored.attempt ?? null,
    notice: stored.notice ?? null,
  };
}

/**
 * @param {string} galleryDir
 * @param {Record<string, unknown>} value
 */
function writeSelection(galleryDir, value) {
  writeJsonAtomic(path.join(galleryDir, SELECTION_FILE), value, PRIVATE_FILE);
}

/**
 * @param {string} reason
 * @param {string} themeId
 * @param {Record<string, unknown>} [extra]
 * @returns {{ ok: false, id: string, reason: string, message: string } & Record<string, unknown>}
 */
function refusal(reason, themeId, extra = {}) {
  return { ok: false, id: themeId, reason, message: STATE_REASON_TEXT[reason] ?? REASON_TEXT[reason], ...extra };
}

const STATE_REASON_TEXT = {
  'not-approved': 'The theme is not approved. Review its files and approve it before it can run.',
  'changed-since-approval': 'The theme changed after it was approved. Review it again and approve the new version.',
  'package-digest-mismatch': 'The theme package is not the one you reviewed. Reload the gallery and review it again.',
  'another-start-open': 'Another window is starting a theme. Wait for it to finish, or return to the standard interface.',
  'attempt-not-open': 'No start of this theme is open for this window.',
  'file-not-listed': 'The file is not part of the approved theme.',
  'digest-mismatch-on-read': 'The file changed while it was being read. Reload the theme and review it again.',
  'previous-start-unfinished': 'The previous start of this theme did not finish. The standard interface is shown; select the theme again to start it.',
  'theme-start-failed': 'The theme did not start. The standard interface is shown.',
};

/**
 * Status of one package for the gallery and the page.
 * @param {string} galleryDir
 * @param {string} themeId
 * @returns {{ id: string, name: string|null, version: string|null, packageDigest: string|null, status: 'available'|'needs-approval'|'changed'|'invalid'|'missing', reason: string|null, message: string|null }}
 */
export function themeStatus(galleryDir, themeId) {
  let pkg = inspectPackage(galleryDir, themeId);
  let base = { id: themeId, name: null, version: null, packageDigest: null };
  if (!pkg.ok) {
    let status = pkg.reason === 'folder-missing' ? 'missing' : 'invalid';
    return { ...base, status, reason: pkg.reason, message: pkg.message };
  }
  base = { id: themeId, name: pkg.manifest.name, version: pkg.manifest.version, packageDigest: pkg.packageDigest };
  let approval = readApprovals(galleryDir)[themeId];
  if (!approval) return { ...base, status: 'needs-approval', reason: 'not-approved', message: STATE_REASON_TEXT['not-approved'] };
  if (approval.packageDigest !== pkg.packageDigest) {
    return { ...base, status: 'changed', reason: 'changed-since-approval', message: STATE_REASON_TEXT['changed-since-approval'] };
  }
  let manifest = pkg.manifest;
  return {
    ...base,
    status: 'available',
    reason: null,
    message: null,
    files: {
      entry: manifest.entry,
      styles: manifest.files.filter((name) => name.endsWith('.css')),
      defaultTrees: manifest.defaultTrees ?? {},
    },
  };
}

/**
 * Records the owner's approval of the exact package the owner reviewed.
 * @param {string} galleryDir
 * @param {string} themeId
 * @param {string} reviewedDigest the package digest the owner was shown
 * @returns {Record<string, unknown>}
 */
export function approveTheme(galleryDir, themeId, reviewedDigest) {
  if (!isThemeId(themeId)) return refusal('invalid-theme-id', String(themeId));
  let pkg = inspectPackage(galleryDir, themeId);
  if (!pkg.ok) return refusal(pkg.reason, themeId);
  if (pkg.packageDigest !== reviewedDigest) return refusal('package-digest-mismatch', themeId);
  let approvals = readApprovals(galleryDir);
  approvals[themeId] = {
    packageDigest: pkg.packageDigest,
    files: pkg.files,
    approvedAt: new Date().toISOString(),
  };
  writeJsonAtomic(path.join(galleryDir, APPROVALS_FILE), approvals, PRIVATE_FILE);
  return { ok: true, id: themeId, status: 'available', packageDigest: pkg.packageDigest };
}

/**
 * Removes the approval; the next load of the theme is refused.
 * @param {string} galleryDir
 * @param {string} themeId
 * @returns {Record<string, unknown>}
 */
export function revokeTheme(galleryDir, themeId) {
  if (!isThemeId(themeId)) return refusal('invalid-theme-id', String(themeId));
  let approvals = readApprovals(galleryDir);
  if (!approvals[themeId]) return { ok: true, id: themeId, removed: false };
  delete approvals[themeId];
  writeJsonAtomic(path.join(galleryDir, APPROVALS_FILE), approvals, PRIVATE_FILE);
  return { ok: true, id: themeId, removed: true };
}

/**
 * A new server process: an attempt left open by an earlier process did not finish. It is cleared and the
 * theme is not selected again until the owner selects it.
 * @param {string} galleryDir
 * @returns {{ recovered: boolean, themeId: string|null }}
 */
export function recoverUnfinishedAttempt(galleryDir) {
  let selection = readSelection(galleryDir);
  if (!selection.attempt) return { recovered: false, themeId: null };
  let themeId = selection.attempt.themeId;
  writeSelection(galleryDir, { selected: null, attempt: null, notice: { reason: 'previous-start-unfinished', themeId } });
  return { recovered: true, themeId };
}

/**
 * Opens a start attempt for an available theme and selects it. The attempt is on disk before this answers.
 * @param {string} galleryDir
 * @param {string} themeId
 * @param {string} reviewedDigest
 * @returns {Record<string, unknown>}
 */
export function beginAttempt(galleryDir, themeId, reviewedDigest) {
  if (!isThemeId(themeId)) return refusal('invalid-theme-id', String(themeId));
  let status = themeStatus(galleryDir, themeId);
  if (status.status !== 'available') return refusal(status.reason ?? status.status, themeId);
  if (status.packageDigest !== reviewedDigest) return refusal('package-digest-mismatch', themeId);
  let selection = readSelection(galleryDir);
  if (selection.attempt) {
    return refusal('another-start-open', themeId, { openAttempt: { themeId: selection.attempt.themeId, startedAt: selection.attempt.startedAt } });
  }
  let attempt = {
    id: crypto.randomBytes(16).toString('hex'),
    themeId,
    packageDigest: status.packageDigest,
    startedAt: new Date().toISOString(),
  };
  writeSelection(galleryDir, {
    selected: { themeId, packageDigest: status.packageDigest },
    attempt,
    notice: null,
  });
  return { ok: true, id: themeId, attemptId: attempt.id, packageDigest: status.packageDigest };
}

/**
 * The page mounted the theme: clears only its own attempt.
 * @param {string} galleryDir
 * @param {string} attemptId
 * @returns {Record<string, unknown>}
 */
export function confirmAttempt(galleryDir, attemptId) {
  let selection = readSelection(galleryDir);
  if (!selection.attempt || selection.attempt.id !== attemptId) return refusal('attempt-not-open', '');
  writeSelection(galleryDir, { selected: selection.selected, attempt: null, notice: null });
  return { ok: true, id: selection.attempt.themeId };
}

/**
 * The page could not start the theme: clears its own attempt, deselects the theme and leaves a notice.
 * @param {string} galleryDir
 * @param {string} attemptId
 * @returns {Record<string, unknown>}
 */
export function abandonAttempt(galleryDir, attemptId) {
  let selection = readSelection(galleryDir);
  if (!selection.attempt || selection.attempt.id !== attemptId) return refusal('attempt-not-open', '');
  let themeId = selection.attempt.themeId;
  writeSelection(galleryDir, { selected: null, attempt: null, notice: { reason: 'theme-start-failed', themeId } });
  return { ok: true, id: themeId };
}

/**
 * The owner's explicit return to the standard interface. Clears the selection, any open attempt and the notice.
 * Writes nothing when there is nothing to clear and no state file exists.
 * @param {string} galleryDir
 * @returns {{ ok: true, clearedAttemptThemeId: string|null }}
 */
export function returnToStandard(galleryDir) {
  let file = path.join(galleryDir, SELECTION_FILE);
  let selection = readSelection(galleryDir);
  let clearedAttemptThemeId = selection.attempt?.themeId ?? null;
  if (fs.existsSync(file)) writeSelection(galleryDir, { selected: null, attempt: null, notice: null });
  return { ok: true, clearedAttemptThemeId };
}

/**
 * The state the page and the gallery read. Attempt ids are not returned.
 * @param {string} galleryDir
 * @returns {Record<string, unknown>}
 */
export function selectionView(galleryDir) {
  let selection = readSelection(galleryDir);
  return {
    selected: selection.selected,
    selectedStatus: selection.selected ? themeStatus(galleryDir, selection.selected.themeId) : null,
    attempt: selection.attempt ? { themeId: selection.attempt.themeId, startedAt: selection.attempt.startedAt } : null,
    notice: selection.notice ? { ...selection.notice, message: STATE_REASON_TEXT[selection.notice.reason] } : null,
  };
}
