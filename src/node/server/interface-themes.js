/**
 * Interface theme packages in the Portal state folder: `<gallery>/interfaces/<theme id>/` with a `theme.json`
 * manifest and the files it lists. Reads only: validation, digests and file bytes. Nothing here is approved,
 * selected or executed; interface-theme-state.js holds the approval and the selection.
 *
 * Limit: approval is a review gate, not a sandbox. Theme code runs with all rights of the portal page and can
 * start agents and change settings; another process of the same user is not stopped from changing the package
 * or the approval record.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const INTERFACE_CONTRACT = 1;
export const INTERFACE_VERSION = 1;
export const PACKAGE_LIMITS = {
  manifestBytes: 64 * 1024,
  fileBytes: 2 * 1024 * 1024,
  files: 64,
  totalBytes: 16 * 1024 * 1024,
};

const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const SECTION_PATTERN = /^[a-z][a-z-]{0,40}$/;
const MANIFEST_NAME = 'theme.json';

export const CONTENT_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webp': 'image/webp',
  '.png': 'image/png',
};

export const REASON_TEXT = {
  'invalid-theme-id': 'The theme id must be 1-40 lower-case letters, digits or hyphens.',
  'folder-missing': 'The theme folder is missing.',
  'symlink-refused': 'The theme folder or a file in it is a symbolic link, which is refused.',
  'not-a-directory': 'The theme path is not a folder.',
  'outside-root': 'The theme folder resolves outside the interfaces folder.',
  'manifest-missing': 'theme.json is missing.',
  'manifest-invalid': 'theme.json is not valid JSON or has an invalid field.',
  'manifest-too-large': 'theme.json is larger than the manifest limit.',
  'contract-unsupported': 'The theme contract version is not supported by this Portal.',
  'interface-version-unsupported': 'The interface version is not supported by this Portal.',
  'manifest-id-mismatch': 'The id in theme.json differs from the folder name.',
  'invalid-file-name': 'A listed file name is not allowed.',
  'file-type-refused': 'A listed file has a type that is not allowed.',
  'svg-refused': 'SVG files are refused in a theme package.',
  'duplicate-file': 'A file is listed twice in theme.json.',
  'entry-not-listed': 'The entry file is not in the listed files, or is not a .js file.',
  'default-tree-not-listed': 'A default tree is not a listed .json file.',
  'file-missing': 'A listed file is missing from the folder.',
  'file-not-regular': 'A listed file is not a regular file.',
  'file-too-large': 'A file is larger than the per-file limit.',
  'file-count-exceeded': 'The package lists or contains too many files.',
  'total-size-exceeded': 'The package is larger than the total size limit.',
  'unlisted-entry': 'The folder holds a file or folder that theme.json does not list.',
};

/**
 * @param {unknown} themeId
 * @returns {boolean}
 */
export function isThemeId(themeId) {
  return typeof themeId === 'string' && THEME_ID_PATTERN.test(themeId);
}

/**
 * @param {string} galleryDir
 * @returns {string}
 */
export function interfacesDir(galleryDir) {
  return path.join(galleryDir, 'interfaces');
}

/**
 * @param {string} reason
 * @param {string} [themeId]
 * @returns {{ ok: false, id: string, reason: string, message: string }}
 */
function refusal(reason, themeId = '') {
  return { ok: false, id: themeId, reason, message: REASON_TEXT[reason] };
}

/**
 * @param {Buffer} bytes
 * @returns {string}
 */
export function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * The package digest covers the sorted names and the digest of every file, the manifest included.
 * @param {Record<string, string>} fileDigests
 * @returns {string}
 */
export function packageDigestOf(fileDigests) {
  let text = Object.keys(fileDigests).sort().map((name) => `${name}\0${fileDigests[name]}\n`).join('');
  return sha256(Buffer.from(text));
}

/**
 * Reads a regular file without following a symbolic link. The size is checked before the bytes are read.
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {{ ok: true, bytes: Buffer } | { ok: false, reason: string }}
 */
export function readRegularFile(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ELOOP') return { ok: false, reason: 'symlink-refused' };
    if (error.code === 'ENOENT') return { ok: false, reason: 'file-missing' };
    throw error;
  }
  try {
    let stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'file-not-regular' };
    if (stat.size > maxBytes) return { ok: false, reason: 'file-too-large' };
    return { ok: true, bytes: fs.readFileSync(fd) };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {string} folder
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function checkFolder(folder, themesRoot, themeId) {
  let stat;
  try {
    stat = fs.lstatSync(folder);
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: false, reason: 'folder-missing' };
    throw error;
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink-refused' };
  if (!stat.isDirectory()) return { ok: false, reason: 'not-a-directory' };
  if (fs.realpathSync(folder) !== path.join(fs.realpathSync(themesRoot), themeId)) {
    return { ok: false, reason: 'outside-root' };
  }
  return { ok: true };
}

/**
 * @param {unknown} manifest
 * @param {string} themeId
 * @returns {string|null} a reason code, null when the manifest is valid
 */
function manifestProblem(manifest, themeId) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return 'manifest-invalid';
  if (manifest.contract !== INTERFACE_CONTRACT) return 'contract-unsupported';
  if (manifest.id !== themeId) return 'manifest-id-mismatch';
  if (manifest.interfaceVersion !== INTERFACE_VERSION) return 'interface-version-unsupported';
  if (typeof manifest.name !== 'string' || !manifest.name || manifest.name.length > 80) return 'manifest-invalid';
  if (typeof manifest.version !== 'string' || !manifest.version || manifest.version.length > 32) return 'manifest-invalid';
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) return 'manifest-invalid';
  if (manifest.files.length > PACKAGE_LIMITS.files) return 'file-count-exceeded';
  let seen = new Set();
  for (let name of manifest.files) {
    if (typeof name !== 'string' || !FILE_NAME_PATTERN.test(name) || name === MANIFEST_NAME) {
      return 'invalid-file-name';
    }
    if (seen.has(name)) return 'duplicate-file';
    seen.add(name);
    let type = path.extname(name).toLowerCase();
    if (type === '.svg') return 'svg-refused';
    if (!CONTENT_TYPES[type]) return 'file-type-refused';
  }
  if (typeof manifest.entry !== 'string' || !seen.has(manifest.entry) || !manifest.entry.endsWith('.js')) {
    return 'entry-not-listed';
  }
  let trees = manifest.defaultTrees ?? {};
  if (typeof trees !== 'object' || Array.isArray(trees)) return 'manifest-invalid';
  for (let [section, file] of Object.entries(trees)) {
    if (!SECTION_PATTERN.test(section)) return 'manifest-invalid';
    if (!seen.has(file) || !file.endsWith('.json')) return 'default-tree-not-listed';
  }
  return null;
}

/**
 * Validates one installed package and reads its bytes once. Never creates or changes anything on disk.
 * @param {string} galleryDir the theme gallery folder in the Portal state folder
 * @param {string} themeId
 * @returns {{ ok: true, id: string, manifest: Record<string, any>, files: Record<string, string>, packageDigest: string, bytes: number } | { ok: false, id: string, reason: string, message: string }}
 */
export function inspectPackage(galleryDir, themeId) {
  if (!isThemeId(themeId)) return refusal('invalid-theme-id', String(themeId));
  let root = interfacesDir(galleryDir);
  let folder = path.join(root, themeId);
  let folderCheck = checkFolder(folder, root, themeId);
  if (!folderCheck.ok) return refusal(folderCheck.reason, themeId);

  let entries = fs.readdirSync(folder, { withFileTypes: true });
  if (entries.length > PACKAGE_LIMITS.files + 1) return refusal('file-count-exceeded', themeId);

  let manifestRead = readRegularFile(path.join(folder, MANIFEST_NAME), PACKAGE_LIMITS.manifestBytes);
  if (!manifestRead.ok) {
    if (manifestRead.reason === 'file-too-large') return refusal('manifest-too-large', themeId);
    if (manifestRead.reason === 'file-missing') return refusal('manifest-missing', themeId);
    return refusal(manifestRead.reason, themeId);
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestRead.bytes.toString('utf8'));
  } catch {
    return refusal('manifest-invalid', themeId);
  }
  let problem = manifestProblem(manifest, themeId);
  if (problem) return refusal(problem, themeId);

  let listed = new Set([MANIFEST_NAME, ...manifest.files]);
  for (let entry of entries) {
    if (!listed.has(entry.name)) return refusal('unlisted-entry', themeId);
  }

  let fileDigests = {};
  let total = manifestRead.bytes.length;
  fileDigests[MANIFEST_NAME] = sha256(manifestRead.bytes);
  for (let name of manifest.files) {
    let read = readRegularFile(path.join(folder, name), PACKAGE_LIMITS.fileBytes);
    if (!read.ok) return refusal(read.reason, themeId);
    total += read.bytes.length;
    if (total > PACKAGE_LIMITS.totalBytes) return refusal('total-size-exceeded', themeId);
    fileDigests[name] = sha256(read.bytes);
  }
  return {
    ok: true,
    id: themeId,
    manifest,
    files: fileDigests,
    packageDigest: packageDigestOf(fileDigests),
    bytes: total,
  };
}

/**
 * Theme folders in the gallery, each inspected. A missing interfaces folder yields an empty list and creates nothing.
 * @param {string} galleryDir
 * @returns {Array<Record<string, any>>}
 */
export function inspectAllPackages(galleryDir) {
  let root = interfacesDir(galleryDir);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort()
    .map((name) => inspectPackage(galleryDir, name));
}
