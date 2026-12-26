import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { KEY_PREFIX_RE, LOCAL_ROOTS, TOKEN_SHAPE_RE } from '../chat-events/redaction.js';
import { git } from '../git-command.js';
import { baseDrift } from '../project-graph/base-drift.js';
import { changedFiles, changedSubmoduleDigests, contentRevision } from '../project-graph/technical-context.js';
import { PUBLIC_CONTENT_PATTERNS } from '../public-content-patterns.js';
import { isCommitForbiddenPath } from '../workflow-commit-policy.js';
import { PreviewRefusal } from './preview-refusal.js';

// The preview folder of a card, copied out of its worktree and checked. Only files the audited revision covers are
// taken: a link, or a file Git ignores, is refused. A refusal names the file and the kind of hit, never the value.

const TITLE_MAX = 120;
// The slug becomes a path, a commit trailer and a command argument.
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const CONTROL_BYTES = /[\x01-\x08\x0e-\x1f\x7f]/g;
export const HIDDEN = /(?:^|\/)\./;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
// Reserved example domains, and image names such as `icon@2x.png`.
const NOT_AN_ADDRESS = /(?:^|\.)example\.(?:com|net|org)$|\.(?:example|invalid|test)$|^\d+x\./i;

const HOME_PATH = 'local home path';
const SECRET_RULES = [
  ...PUBLIC_CONTENT_PATTERNS.filter(rule => rule.label !== HOME_PATH),
  {
    label: 'access key',
    pattern: KEY_PREFIX_RE,
  },
  {
    label: 'access token',
    pattern: TOKEN_SHAPE_RE,
  },
];

const CONTENT_RULES = [
  ...SECRET_RULES,
  ...PUBLIC_CONTENT_PATTERNS.filter(rule => rule.label === HOME_PATH),
  {
    label: 'local absolute path',
    pattern: new RegExp(`(?<![\\w.-])/${LOCAL_ROOTS}/[^\\s/"'<>]+/|file:///?${LOCAL_ROOTS}/|(?<![\\w.-])/Volumes/\\w|\\b[A-Za-z]:\\\\{1,2}Users\\\\`),
  },
  {
    // Not every `~/`: minified code negates regular expressions, and bundlers use it as an alias.
    label: 'home folder path',
    pattern: /(?<![\w)\]])~\/(?:\.[a-z]{3}|(?:Desktop|Documents|Downloads|Library|Projects)\/)/,
  },
  {
    // A host without a port is common in library code.
    label: 'local network address',
    pattern: /\b(?:https?|wss?):\/\/(?:(?:localhost|127\.0\.0\.1|\[::1\]):\d|(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d|[\w-]+\.local\b)/i,
  },
  {
    // An id in mixed case or a UUID tells an access link from an article or a module path.
    label: 'private share link',
    pattern: /(?:\/p\/(?=[^/]*\d)|https?:\/\/[^\s"'<>]{1,200}\/(?:p|share|chat|artifacts?|project|code)\/)(?:[0-9a-f]{8}-[0-9a-f]{4}-|(?=[\w-]*[a-z])(?=[\w-]*[A-Z])[\w-]{8,}(?:[/"'?#\s<]|$))/,
  },
  {
    label: 'private document link',
    pattern: /\b(?:docs|drive)\.google\.com\/\S|\bnotion\.(?:so|site)\/\S|\bsharepoint\.com\/\S|\bdropbox\.com\/(?:s|scl)\//i,
  },
];

function firstHit(rules, text, harmless = null) {
  return rules.find(({ label, pattern }) => {
    if (!harmless) return text.search(pattern) !== -1;
    let every = new RegExp(pattern, `${pattern.flags.replace('g', '')}g`);
    for (let match = every.exec(text); match; match = every.exec(text)) {
      let length = harmless(label, match);
      if (!length) return true;
      every.lastIndex = match.index + length;
    }
    return false;
  })?.label ?? null;
}

/**
 * The bytes as text for the rules. Without the NUL bytes UTF-16 text reads as plain text, and one such byte hides nothing.
 * @param {Buffer} bytes
 * @returns {string}
 */
export function searchableText(bytes) {
  return bytes.toString('latin1').replaceAll('\0', '');
}

/**
 * @param {string} text
 * @returns {string|null} the kind of key or credential in the text, or null
 */
export function secretHit(text) {
  return firstHit(SECRET_RULES, text);
}

/**
 * @param {string} text
 * @param {{ binary?: boolean, harmless?: ((label: string, match: RegExpExecArray) => number)|null }} [options] binary data is not
 *   searched for addresses: random bytes look like them; `harmless`: how much of a match is no hit, nothing for a preview
 * @returns {string|null} the kind of content that may not be published, or null
 */
export function contentHit(text, { binary = false, harmless = null } = {}) {
  let hit = firstHit(CONTENT_RULES, text, harmless);
  if (hit) return hit;
  if (binary) return null;
  for (let [, domain] of text.matchAll(EMAIL)) {
    if (!NOT_AN_ADDRESS.test(domain)) return 'email address';
  }
  return null;
}

/**
 * @param {string} file
 * @param {string} text what the file holds, or a part of it
 * @param {((label: string, match: RegExpExecArray) => number)|null} [harmless] see contentHit
 * @returns {string|null} the kind of content in the name or the text that may not be published, or null
 */
export function fileHit(file, text, harmless = null) {
  let binary = (text.match(CONTROL_BYTES)?.length ?? 0) > text.length / 50;
  return contentHit(file) ?? contentHit(text, { binary, harmless });
}

/**
 * @param {unknown} input
 * @returns {{ slug: string, title: string, path: string }}
 */
export function previewRequest(input) {
  let { slug, title, path: folder } = /** @type {Record<string, any>} */ (input ?? {});
  if (!SLUG.test(String(slug ?? ''))) throw new PreviewRefusal('invalid_slug', 'slug takes lowercase letters, digits and hyphens');
  let name = typeof title === 'string' ? title.trim() : '';
  if (!name || name.length > TITLE_MAX || /[\r\n]/.test(name)) throw new PreviewRefusal('invalid_title', `title needs one line of at most ${TITLE_MAX} characters`);
  let hit = contentHit(name);
  if (hit) throw new PreviewRefusal('content_refused', `the title contains: ${hit}`);
  if (typeof folder !== 'string' || !folder.trim()) throw new PreviewRefusal('invalid_path', 'path names the preview folder inside the card worktree');
  return {
    slug,
    title: name,
    path: folder.trim(),
  };
}

async function listFiles(cwd, flags, paths) {
  let listed = await git(['--literal-pathspecs', 'ls-files', '-z', ...flags, '--exclude-standard', '--', ...paths], cwd);
  if (!listed.ok) throw new PreviewRefusal('worktree_unreadable', 'cannot list the files of the preview');
  return listed.stdout.split('\0').filter(file => file && path.basename(file) !== '.DS_Store');
}

/**
 * The files under `paths` that Git ignores: they would be missing from a commit without a word.
 * @param {string} cwd
 * @param {string[]} paths
 * @returns {Promise<string[]>}
 */
export function ignoredFiles(cwd, paths) {
  return listFiles(cwd, ['--others', '--ignored'], paths);
}

async function previewFolder(root, folder, { committed }) {
  let wanted = path.resolve(root, folder);
  let real = committed ? wanted : await fs.realpath(wanted).catch(() => null);
  if (!wanted.startsWith(root + path.sep) || (real && real !== wanted)) {
    throw new PreviewRefusal('outside_preview', 'the preview folder must be a real folder inside the card worktree');
  }
  if (!committed && (!real || !(await fs.stat(real)).isDirectory())) throw new PreviewRefusal('invalid_path', 'the preview folder does not exist');
  return path.relative(root, wanted).split(path.sep).join('/');
}

// The revision an audit records, with the copied bytes in place of the worktree's. A file the audit was not shown as
// changed has to be the version of the base commit, and no index flag may hide that it is not.
async function copiedRevision(root, { baseSha, baseHead }, folder, copied, target) {
  let changed = await changedFiles(root, baseSha);
  let tracked = await listFiles(root, ['--cached', '-v'], [folder]);
  let gitDir = await git(['rev-parse', '--absolute-git-dir'], root);
  let diff = await git([`--git-dir=${gitDir.stdout.trim()}`, `--work-tree=${target}`, '--no-optional-locks', '--literal-pathspecs',
    '-c', 'core.fileMode=false', '-c', 'core.checkStat=default', 'diff', '--name-only', '--no-renames', '-z', String(baseSha), '--', folder], target);
  if (!diff.ok) throw new PreviewRefusal('worktree_unreadable', 'the copied preview cannot be compared with the audited revision');
  let differs = diff.stdout.split('\0');
  let unseen = copied.find(file => !changed.includes(file) && (differs.includes(file) || !tracked.includes(`H ${file}`)));
  if (unseen) throw new PreviewRefusal('not_audited', `the audit was not shown this version of the file: ${unseen}`);
  let submodules = await changedSubmoduleDigests(root, baseSha);
  if (!submodules) throw new PreviewRefusal('worktree_unreadable', 'the submodules cannot be compared with the audited revision');
  let drift = await baseDrift(root, { baseSha, baseHead, files: changed });
  if (!drift) throw new PreviewRefusal('worktree_unreadable', 'the card cannot be compared with its base branch');
  return contentRevision(changed, file => path.join(file.startsWith(`${folder}/`) ? target : root, file), [...submodules, ...drift]);
}

/**
 * The hash a publication is bound to: slug, title and every file of the copied folder.
 * @param {string} dir
 * @param {{ slug: string, title?: string }} request
 * @returns {Promise<string>}
 */
export async function copiedContentHash(dir, { slug, title }) {
  let digest = createHash('sha256').update(JSON.stringify([slug, title]));
  let entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  let files = entries.filter(entry => !entry.isDirectory()).map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)));
  for (let file of files.sort()) {
    digest.update(`\0${file}\0${createHash('sha256').update(await fs.readFile(path.join(dir, file))).digest('hex')}`);
  }
  return digest.digest('hex');
}

/**
 * Copies the preview folder into `target`, under the same path, and returns the hash its publication is bound to and the
 * revision an audit has to have passed.
 * @param {{ worktreePath: string, baseSha?: string, baseHead?: string|null, shared?: import('../shared-copy/preview-source.js').PreviewSource|null,
 *   request: ReturnType<typeof previewRequest>, target: string }} input `shared`: the files of the card in a shared copy, which has no `baseSha`
 * @returns {Promise<{ contentHash: string, revision: string, folder: string }>}
 */
export async function snapshotPreview({ worktreePath, baseSha, baseHead = null, shared = null, request, target }) {
  let root = await fs.realpath(worktreePath);
  let committed = Boolean(shared?.committed);
  let folder = await previewFolder(root, request.path, { committed });
  let [unaudited] = committed ? [] : await ignoredFiles(root, [folder]);
  if (unaudited) throw new PreviewRefusal('not_audited', `Git ignores this file, so the audit did not cover it: ${unaudited}`);

  let present = committed ? [] : await listFiles(root, ['--cached', '--others'], [folder]);
  let { files, from } = shared ? await shared.open(folder, present, target) : { files: present, from: root };
  let copied = [];
  for (let listed of files.sort()) {
    let source = path.join(from, listed);
    let stat = await fs.lstat(source).catch(() => null);
    // Deleted in the worktree, but not in the index yet.
    if (!stat) continue;
    let file = listed.slice(folder.length + 1);
    if (!stat.isFile()) throw new PreviewRefusal('outside_preview', `only regular files are published, not a link: ${file}`);
    if (isCommitForbiddenPath(file) || HIDDEN.test(file)) throw new PreviewRefusal('content_refused', `this file is never published: ${file}`);
    let body = await fs.readFile(source);
    let hit = fileHit(file, searchableText(body));
    if (hit) throw new PreviewRefusal('content_refused', `${file} contains: ${hit}`);
    await fs.mkdir(path.dirname(path.join(target, listed)), { recursive: true });
    await fs.writeFile(path.join(target, listed), body);
    copied.push(listed);
  }
  if (!copied.length) throw new PreviewRefusal('invalid_path', 'the preview folder is empty');
  return {
    contentHash: await copiedContentHash(path.join(target, folder), request),
    revision: shared ? await shared.revision(folder, copied, target)
      : await copiedRevision(root, { baseSha, baseHead }, folder, copied, target),
    folder,
  };
}
