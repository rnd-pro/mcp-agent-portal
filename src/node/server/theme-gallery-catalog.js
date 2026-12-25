// Theme gallery folder: optional themes read from the Portal's own state directory. The folder is data only.
// Records are validated here; nothing in the folder is executed or served except picture files whose bytes
// match their declared type. The client never names a path: it names an entry id and a picture index.
import fs from 'node:fs';
import path from 'node:path';
import { portalStatePath } from '../ops/portal-paths.js';
import { isServerDemoMode } from './demo-mode.js';
import { isPathInside } from './project-containment.js';

export const THEME_GALLERY_CONTRACT = 1;
const MANIFEST_NAME = 'catalog.json';
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_PICTURE_BYTES = 4 * 1024 * 1024;
const ID_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
const FILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,80}\.(webp|png|jpe?g)$/i;
const TASK_PATTERN = /^#?\d{1,6}$/;
const KINDS = ['skin', 'interface'];
const MODES = ['dark', 'light'];

/**
 * @param {string} [dir]
 * @returns {string}
 */
export function themeGalleryFolder(dir) {
  return dir ?? portalStatePath(['theme-gallery']);
}

/**
 * @param {Buffer} bytes
 * @returns {string|null} the image type the bytes really have
 */
export function sniffPictureType(bytes) {
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return null;
}

const TYPE_BY_EXTENSION = { '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

function text(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max ? value : null;
}

function validateFamily(raw) {
  let id = typeof raw?.id === 'string' && ID_PATTERN.test(raw.id) ? raw.id : null;
  let name = text(raw?.name, 60);
  let description = text(raw?.description, 240);
  let task = raw?.task == null ? null : (typeof raw.task === 'string' && TASK_PATTERN.test(raw.task) ? raw.task.replace(/^#/, '') : undefined);
  if (!id || !name || !description || task === undefined) return { reason: 'invalid family record' };
  return { record: { id, name, description, task } };
}

function validatePictureRef(raw) {
  let src = typeof raw?.src === 'string' ? raw.src : '';
  if (!FILE_PATTERN.test(src)) return null;
  return { src, label: text(raw?.label, 80) ?? '', mode: MODES.includes(raw?.mode) ? raw.mode : null };
}

function validateLink(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 300) return undefined;
  try {
    let url = new URL(value);
    return url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function validateOption(raw) {
  let id = typeof raw?.id === 'string' && ID_PATTERN.test(raw.id) ? raw.id : null;
  let label = text(raw?.label, 60);
  let values = Array.isArray(raw?.values)
    ? raw.values.slice(0, 12).filter((value) => text(value, 40) !== null)
    : [];
  if (!id || !label || values.length === 0) return null;
  return { id, label, values };
}

function validateOptions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 6).map(validateOption).filter(Boolean);
}

function validateEntry(raw) {
  let id = typeof raw?.id === 'string' && ID_PATTERN.test(raw.id) ? raw.id : null;
  let name = text(raw?.name, 60);
  let description = text(raw?.description, 240);
  let family = typeof raw?.family === 'string' && ID_PATTERN.test(raw.family) ? raw.family : null;
  let kind = KINDS.includes(raw?.kind) ? raw.kind : null;
  let modes = Array.isArray(raw?.colourModes) ? raw.colourModes.filter((mode) => MODES.includes(mode)) : null;
  let preview = validateLink(raw?.preview);
  if (raw?.contract !== THEME_GALLERY_CONTRACT || !id || !name || !description || !family || !kind) {
    return { reason: 'invalid entry record' };
  }
  if (preview === undefined) return { reason: 'preview link must be https' };
  let pictures = Array.isArray(raw.pictures)
    ? raw.pictures.slice(0, 12).map(validatePictureRef).filter(Boolean)
    : [];
  let thumbnail = validatePictureRef(raw.thumbnail);
  let alt = text(raw.thumbnail?.alt, 200) ?? name;
  return {
    record: {
      contract: THEME_GALLERY_CONTRACT,
      id,
      name,
      description,
      family,
      kind,
      colourModes: modes,
      tone: MODES.includes(raw.tone) ? raw.tone : null,
      options: validateOptions(raw.options),
      thumbnail: thumbnail ? { src: thumbnail.src, alt } : null,
      pictures,
      preview: preview ?? null,
      state: 'concept',
      internal: true,
    },
  };
}

function validateIdea(raw) {
  let id = typeof raw?.id === 'string' && ID_PATTERN.test(raw.id) ? raw.id : null;
  let name = text(raw?.name, 60);
  let description = text(raw?.description, 240);
  let task = raw?.task == null ? null : (typeof raw.task === 'string' && TASK_PATTERN.test(raw.task) ? raw.task.replace(/^#/, '') : undefined);
  let preview = validateLink(raw?.preview);
  if (!id || !name || !description || task === undefined) return { reason: 'invalid idea record' };
  if (preview === undefined) return { reason: 'preview link must be https' };
  return { record: { id, name, description, task, preview: preview ?? null, internal: true } };
}

function emptyResult(notice = null) {
  return { families: [], entries: [], ideas: [], skipped: [], notice };
}

/**
 * Read the manifest through the same checks for every reader: a regular file by lstat, a size limit and the contract version.
 * @param {string} dir
 * @returns {{ status: 'ok', manifest: Record<string, any> } | { status: 'missing' } | { status: 'unreadable' }}
 */
function loadManifest(dir) {
  let manifestPath = path.join(dir, MANIFEST_NAME);
  let stat;
  try {
    stat = fs.lstatSync(manifestPath);
  } catch (error) {
    return error.code === 'ENOENT' ? { status: 'missing' } : { status: 'unreadable' };
  }
  if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) return { status: 'unreadable' };
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return { status: 'unreadable' };
  }
  if (manifest?.contract !== THEME_GALLERY_CONTRACT) return { status: 'unreadable' };
  return { status: 'ok', manifest };
}

/**
 * Read and validate the folder. Missing folder: empty result without a notice. Demo mode never reads it.
 * @param {{ dir?: string, demo?: boolean }} [options]
 */
export function readThemeGallery(options = {}) {
  if (options.demo ?? isServerDemoMode()) return emptyResult();
  let dir = themeGalleryFolder(options.dir);
  let loaded = loadManifest(dir);
  if (loaded.status === 'missing') return emptyResult();
  if (loaded.status !== 'ok') return emptyResult('manifest-unreadable');
  let manifest = loaded.manifest;

  let skipped = [];
  let families = [];
  let seenFamilies = new Set();
  for (let [index, raw] of (Array.isArray(manifest.families) ? manifest.families : []).entries()) {
    let result = validateFamily(raw);
    if (!result.record || seenFamilies.has(result.record.id)) {
      skipped.push({ kind: 'family', index, reason: result.reason ?? 'duplicate id' });
      continue;
    }
    seenFamilies.add(result.record.id);
    families.push(result.record);
  }

  let entries = [];
  let seenEntries = new Set();
  for (let [index, raw] of (Array.isArray(manifest.entries) ? manifest.entries : []).entries()) {
    let result = validateEntry(raw);
    if (!result.record || seenEntries.has(result.record.id)) {
      skipped.push({ kind: 'entry', index, reason: result.reason ?? 'duplicate id' });
      continue;
    }
    seenEntries.add(result.record.id);
    let record = result.record;
    if (raw.thumbnail != null && (!record.thumbnail || !pictureExists(dir, record.thumbnail.src))) {
      skipped.push({ kind: 'picture', index, reason: 'thumbnail file missing or not a picture' });
      record = { ...record, thumbnail: null };
    }
    entries.push(record);
  }

  let ideas = [];
  let seenIdeas = new Set();
  for (let [index, raw] of (Array.isArray(manifest.ideas) ? manifest.ideas : []).entries()) {
    let result = validateIdea(raw);
    if (!result.record || seenIdeas.has(result.record.id)) {
      skipped.push({ kind: 'idea', index, reason: result.reason ?? 'duplicate id' });
      continue;
    }
    seenIdeas.add(result.record.id);
    ideas.push(result.record);
  }

  return {
    families,
    entries,
    ideas,
    skipped,
    notice: skipped.length ? 'entries-skipped' : null,
  };
}

/**
 * A picture file is served only when it sits directly in the folder, is a regular file, and its bytes match.
 * @param {string} dir
 * @param {string} src
 * @returns {boolean}
 */
function pictureExists(dir, src) {
  return resolvePictureFile(dir, src) !== null;
}

/**
 * @param {string} dir
 * @param {string} src
 * @returns {string|null} absolute path of a checked picture
 */
export function resolvePictureFile(dir, src) {
  if (!FILE_PATTERN.test(src)) return null;
  let file = path.join(dir, src);
  try {
    let stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PICTURE_BYTES) return null;
    let real = fs.realpathSync(file);
    if (!isPathInside(fs.realpathSync(dir), real)) return null;
    let head = fs.readFileSync(real).subarray(0, 16);
    let sniffed = sniffPictureType(head);
    if (!sniffed || sniffed !== TYPE_BY_EXTENSION[path.extname(src).toLowerCase()]) return null;
    return real;
  } catch {
    return null;
  }
}

/**
 * Map an entry id and picture index to a checked file. Index 0 is the thumbnail, then the pictures.
 * @param {{ dir?: string, demo?: boolean }} options
 * @param {string} entryId
 * @param {number} index
 * @returns {{ file: string, type: string }|null}
 */
export function findThemeGalleryPicture(options, entryId, index) {
  if (options.demo ?? isServerDemoMode()) return null;
  let dir = themeGalleryFolder(options.dir);
  let loaded = loadManifest(dir);
  if (loaded.status !== 'ok') return null;
  let manifest = loaded.manifest;
  let seen = new Set();
  let record = null;
  for (let raw of Array.isArray(manifest.entries) ? manifest.entries : []) {
    let result = validateEntry(raw);
    if (!result.record || seen.has(result.record.id)) continue;
    seen.add(result.record.id);
    if (result.record.id === entryId) {
      record = result.record;
      break;
    }
  }
  if (!record) return null;
  let ref = index === 0 ? record.thumbnail : record.pictures[index - 1];
  let src = ref?.src ?? '';
  let file = resolvePictureFile(dir, src);
  if (!file) return null;
  return { file, type: TYPE_BY_EXTENSION[path.extname(src).toLowerCase()] };
}
