import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { KEY_PREFIX_RE, TOKEN_SHAPE_RE } from '../chat-events/redaction.js';
import { git } from '../git-command.js';
import { PUBLIC_CONTENT_PATTERNS } from '../public-content-patterns.js';
import { isCommitForbiddenPath } from '../workflow-commit-policy.js';
import { PreviewRefusal } from './preview-refusal.js';

// The preview folder of a card, copied out of its worktree and checked. Only files the audited revision covers are
// taken: a link, or a file Git ignores, is refused. A refusal names the file and the kind of hit, never the value.

export const PREVIEW_LIMITS = Object.freeze({
  // Workers Static Assets refuse a larger file. Their limit of 20,000 files is for the whole site; its dry run checks it.
  fileBytes: 25 * 1024 * 1024,
  totalBytes: 100 * 1024 * 1024,
  files: 1000,
});

const MIB = 1024 * 1024;
const TITLE_MAX = 120;
const SLUG = /^[a-z0-9][a-z0-9-]{1,48}$/;
const ALBUM_IMAGE = /\.(?:png|jpe?g|webp)$/i;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
// Reserved example domains, and image names such as `icon@2x.png`.
const NOT_AN_ADDRESS = /(?:^|\.)example\.(?:com|net|org)$|\.(?:example|invalid|test)$|^\d+x\./i;

const TYPE_RULES = Object.freeze({
  album: files => {
    let other = files.find(file => !ALBUM_IMAGE.test(file) || file.split('/').length > 2);
    if (other) return `an album takes PNG, JPEG and WebP images at most one folder deep: ${other}`;
    return files.length ? null : 'the album has no images';
  },
  interactive: files => (files.includes('index.html') ? null : 'a static interactive build needs index.html at its root'),
});

const CONTENT_RULES = [
  ...PUBLIC_CONTENT_PATTERNS,
  {
    label: 'access key',
    pattern: KEY_PREFIX_RE,
  },
  {
    label: 'access token',
    pattern: TOKEN_SHAPE_RE,
  },
  {
    label: 'local absolute path',
    pattern: /(?<![\w.-])\/(?:Users|home|root|private\/(?:tmp|var)|var\/folders)\/[^\s/"'<>]+\/|\b[A-Za-z]:\\{1,2}Users\\/,
  },
  {
    label: 'private document link',
    pattern: /\b(?:docs|drive)\.google\.com\/\S|\bnotion\.(?:so|site)\/\S|\bsharepoint\.com\/\S|\bdropbox\.com\/(?:s|scl)\//i,
  },
];

/**
 * @param {string} text
 * @param {{ binary?: boolean }} [options] binary data is not searched for addresses: random bytes look like them
 * @returns {string|null} the kind of content that may not be published, or null
 */
export function contentHit(text, { binary = false } = {}) {
  let rule = CONTENT_RULES.find(({ pattern }) => text.search(pattern) !== -1);
  if (rule) return rule.label;
  if (binary) return null;
  for (let [, domain] of text.matchAll(EMAIL)) {
    if (!NOT_AN_ADDRESS.test(domain)) return 'email address';
  }
  return null;
}

/**
 * @param {unknown} input
 * @returns {{ slug: string, title: string, type: 'album'|'interactive', path: string }}
 */
export function previewRequest(input) {
  let { slug, title, type, path: folder } = /** @type {Record<string, any>} */ (input ?? {});
  if (!Object.hasOwn(TYPE_RULES, String(type))) {
    throw new PreviewRefusal('owner_decision_required', 'only an album or an interactive static preview is published this way; ask the owner about anything else');
  }
  if (!SLUG.test(String(slug ?? ''))) throw new PreviewRefusal('invalid_slug', 'slug needs 2 to 49 lowercase letters, digits and hyphens');
  let name = typeof title === 'string' ? title.trim() : '';
  if (!name || name.length > TITLE_MAX || /[\r\n]/.test(name)) throw new PreviewRefusal('invalid_title', `title needs one line of at most ${TITLE_MAX} characters`);
  let hit = contentHit(name);
  if (hit) throw new PreviewRefusal('content_refused', `the title contains: ${hit}`);
  if (typeof folder !== 'string' || !folder.trim()) throw new PreviewRefusal('invalid_path', 'path names the preview folder inside the card worktree');
  return {
    slug,
    title: name,
    type,
    path: folder.trim(),
  };
}

async function previewRoot(worktreePath, folder) {
  let root = await fs.realpath(worktreePath);
  let wanted = path.resolve(root, folder);
  let real = await fs.realpath(wanted).catch(() => null);
  if (!wanted.startsWith(root + path.sep) || (real && real !== wanted)) {
    throw new PreviewRefusal('outside_preview', 'the preview folder must be a real folder inside the card worktree');
  }
  if (!real || !(await fs.stat(real)).isDirectory()) throw new PreviewRefusal('invalid_path', 'the preview folder does not exist');
  return {
    root,
    dir: real,
  };
}

async function listFiles(dir, prefix = '') {
  let files = [];
  for (let entry of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    let file = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(dir, file));
    else if (entry.isFile()) files.push(file);
    else throw new PreviewRefusal('outside_preview', `only regular files are published, not a link: ${file}`);
  }
  return files.sort();
}

async function auditedFiles(root, dir) {
  let relative = path.relative(root, dir).split(path.sep).join('/');
  let listed = await git(['--literal-pathspecs', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', relative], root);
  if (!listed.ok) throw new PreviewRefusal('worktree_unreadable', 'cannot list the files of the card worktree');
  return new Set(listed.stdout.split('\0').filter(Boolean).map(file => file.slice(relative.length + 1)));
}

/**
 * Copies the preview folder to `target` and returns the hash its publication is bound to.
 * @param {{ worktreePath: string, request: ReturnType<typeof previewRequest>, target: string, limits?: { fileBytes: number, totalBytes: number, files: number } }} input
 * @returns {Promise<{ contentHash: string, files: string[] }>}
 */
export async function snapshotPreview({ worktreePath, request, target, limits = PREVIEW_LIMITS }) {
  let { root, dir } = await previewRoot(worktreePath, request.path);
  let files = await listFiles(dir);
  if (files.length > limits.files) throw new PreviewRefusal('too_large', `the preview has ${files.length} files; the limit is ${limits.files}`);
  let forbidden = files.find(file => isCommitForbiddenPath(file) || file.split('/').some(part => part.startsWith('.')));
  if (forbidden) throw new PreviewRefusal('content_refused', `this file is never published: ${forbidden}`);
  let audited = await auditedFiles(root, dir);
  let unaudited = files.find(file => !audited.has(file));
  if (unaudited) throw new PreviewRefusal('not_audited', `Git ignores this file, so the audit did not cover it: ${unaudited}`);
  let typeProblem = TYPE_RULES[request.type](files);
  if (typeProblem) throw new PreviewRefusal('invalid_preview', typeProblem);

  let digest = createHash('sha256').update(JSON.stringify([request.slug, request.title, request.type]));
  let total = 0;
  for (let file of files) {
    let source = path.join(dir, file);
    let { size } = await fs.stat(source);
    total += size;
    if (size > limits.fileBytes) throw new PreviewRefusal('too_large', `${file} is ${(size / MIB).toFixed(1)} MiB; the limit is ${limits.fileBytes / MIB} MiB per file`);
    if (total > limits.totalBytes) throw new PreviewRefusal('too_large', `the preview is larger than ${limits.totalBytes / MIB} MiB`);
    let body = await fs.readFile(source);
    let binary = body.includes(0);
    let hit = contentHit(file) ?? contentHit(body.toString(binary ? 'latin1' : 'utf8'), { binary });
    if (hit) throw new PreviewRefusal('content_refused', `${file} contains: ${hit}`);
    digest.update(`\0${file}\0${createHash('sha256').update(body).digest('hex')}`);
    await fs.mkdir(path.dirname(path.join(target, file)), { recursive: true });
    await fs.writeFile(path.join(target, file), body);
  }
  return {
    contentHash: digest.digest('hex'),
    files,
  };
}
