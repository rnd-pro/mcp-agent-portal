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

const TITLE_MAX = 120;
// The slug becomes a path, a commit trailer and a command argument.
const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const HIDDEN = /(?:^|\/)\./;
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
// Reserved example domains, and image names such as `icon@2x.png`.
const NOT_AN_ADDRESS = /(?:^|\.)example\.(?:com|net|org)$|\.(?:example|invalid|test)$|^\d+x\./i;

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

async function previewFolder(root, folder) {
  let wanted = path.resolve(root, folder);
  let real = await fs.realpath(wanted).catch(() => null);
  if (!wanted.startsWith(root + path.sep) || (real && real !== wanted)) {
    throw new PreviewRefusal('outside_preview', 'the preview folder must be a real folder inside the card worktree');
  }
  if (!real || !(await fs.stat(real)).isDirectory()) throw new PreviewRefusal('invalid_path', 'the preview folder does not exist');
  return path.relative(root, real).split(path.sep).join('/');
}

/**
 * Copies the preview folder to `target` and returns the hash its publication is bound to.
 * @param {{ worktreePath: string, request: ReturnType<typeof previewRequest>, target: string }} input
 * @returns {Promise<string>}
 */
export async function snapshotPreview({ worktreePath, request, target }) {
  let root = await fs.realpath(worktreePath);
  let folder = await previewFolder(root, request.path);
  let [unaudited] = await ignoredFiles(root, [folder]);
  if (unaudited) throw new PreviewRefusal('not_audited', `Git ignores this file, so the audit did not cover it: ${unaudited}`);

  let digest = createHash('sha256').update(JSON.stringify([request.slug, request.title]));
  let copied = 0;
  for (let listed of (await listFiles(root, ['--cached', '--others'], [folder])).sort()) {
    let source = path.join(root, listed);
    let stat = await fs.lstat(source).catch(() => null);
    // Deleted in the worktree, but not in the index yet.
    if (!stat) continue;
    let file = listed.slice(folder.length + 1);
    if (!stat.isFile()) throw new PreviewRefusal('outside_preview', `only regular files are published, not a link: ${file}`);
    if (isCommitForbiddenPath(file) || HIDDEN.test(file)) throw new PreviewRefusal('content_refused', `this file is never published: ${file}`);
    let body = await fs.readFile(source);
    let binary = body.includes(0);
    let hit = contentHit(file) ?? contentHit(body.toString(binary ? 'latin1' : 'utf8'), { binary });
    if (hit) throw new PreviewRefusal('content_refused', `${file} contains: ${hit}`);
    digest.update(`\0${file}\0${createHash('sha256').update(body).digest('hex')}`);
    await fs.mkdir(path.dirname(path.join(target, file)), { recursive: true });
    await fs.writeFile(path.join(target, file), body);
    copied += 1;
  }
  if (!copied) throw new PreviewRefusal('invalid_path', 'the preview folder is empty');
  return digest.digest('hex');
}
