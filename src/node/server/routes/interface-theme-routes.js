import fs from 'node:fs';
import path from 'node:path';
import { portalStatePath } from '../../ops/portal-paths.js';
import { isServerDemoMode } from '../demo-mode.js';
import { hasPageHeaders, localPageRefusal, localPageWriteRefusal } from '../network-auth.js';
import {
  CONTENT_TYPES,
  inspectPackage,
  interfacesDir,
  PACKAGE_LIMITS,
  readRegularFile,
  sha256,
} from '../interface-themes.js';
import {
  abandonAttempt,
  approveTheme,
  beginAttempt,
  confirmAttempt,
  readApprovals,
  recoverUnfinishedAttempt,
  returnToStandard,
  revokeTheme,
  selectionView,
  themeStatus,
} from '../interface-theme-state.js';
import { json, parseBody } from './http.js';

const FILE_ROUTE = /^\/interface-themes\/([a-z0-9][a-z0-9-]{0,39})\/([0-9a-f]{64})\/([A-Za-z0-9][A-Za-z0-9._-]{0,80})$/;

/**
 * @returns {string} the theme gallery folder in the Portal state folder
 */
export function defaultGalleryDir() {
  return portalStatePath(['theme-gallery']);
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {string|null}
 */
function writeRefusal(req) {
  return localPageWriteRefusal(req) ?? (hasPageHeaders(req) ? null : 'portal page required');
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} result
 */
function respondResult(res, result) {
  json(res, result, result.ok ? 200 : 409);
}

/**
 * Turns a failure into a JSON error. The way back to the standard interface never depends on a theme, so a
 * failing state read must not take the Portal down.
 * @param {import('node:http').ServerResponse} res
 * @param {() => Promise<void>|void} action
 */
async function guarded(res, action) {
  try {
    await action();
  } catch (error) {
    json(res, { error: error.message }, 500);
  }
}

/**
 * @param {string} galleryDir
 * @returns {Array<Record<string, unknown>>}
 */
function themeStatuses(galleryDir) {
  let root = interfacesDir(galleryDir);
  if (isServerDemoMode() || !fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort()
    .map((name) => themeStatus(galleryDir, name));
}

/**
 * Interface theme routes. The gallery folder is read once at creation: a server process that finds an attempt
 * left open by an earlier process clears it here, before it answers anything.
 * @param {{ galleryDir?: string }} [options]
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void>}
 */
export function createInterfaceThemeRoutes({ galleryDir = defaultGalleryDir() } = {}) {
  let startup = { recovered: false, error: null };
  try {
    startup = { ...recoverUnfinishedAttempt(galleryDir), error: null };
  } catch (error) {
    startup = { recovered: false, error: error.message };
  }
  return {
    'GET /api/interface-themes': (req, res) => guarded(res, () => {
      let refusal = localPageRefusal(req);
      if (refusal) {
        json(res, { error: refusal }, 403);
        return;
      }
      json(res, {
        themes: themeStatuses(galleryDir),
        selection: selectionView(galleryDir),
        startupError: startup.error,
      });
    }),

    'POST /api/interface-themes/approve': (req, res) => guarded(res, async () => {
      let refusal = writeRefusal(req);
      if (refusal) return json(res, { error: refusal }, 403);
      let body = await parseBody(req);
      respondResult(res, approveTheme(galleryDir, String(body.id ?? ''), String(body.packageDigest ?? '')));
    }),

    'POST /api/interface-themes/revoke': (req, res) => guarded(res, async () => {
      let refusal = writeRefusal(req);
      if (refusal) return json(res, { error: refusal }, 403);
      let body = await parseBody(req);
      respondResult(res, revokeTheme(galleryDir, String(body.id ?? '')));
    }),

    'POST /api/interface-themes/attempts': (req, res) => guarded(res, async () => {
      let refusal = writeRefusal(req);
      if (refusal) return json(res, { error: refusal }, 403);
      let body = await parseBody(req);
      respondResult(res, beginAttempt(galleryDir, String(body.id ?? ''), String(body.packageDigest ?? '')));
    }),

    'POST /api/interface-themes/attempts/confirm': (req, res) => guarded(res, async () => {
      let refusal = writeRefusal(req);
      if (refusal) return json(res, { error: refusal }, 403);
      let body = await parseBody(req);
      respondResult(res, confirmAttempt(galleryDir, String(body.attemptId ?? '')));
    }),

    'POST /api/interface-themes/attempts/abandon': (req, res) => guarded(res, async () => {
      let refusal = writeRefusal(req);
      if (refusal) return json(res, { error: refusal }, 403);
      let body = await parseBody(req);
      respondResult(res, abandonAttempt(galleryDir, String(body.attemptId ?? '')));
    }),

    'POST /api/interface-themes/standard': (req, res) => guarded(res, async () => {
      let refusal = writeRefusal(req);
      if (refusal) return json(res, { error: refusal }, 403);
      json(res, returnToStandard(galleryDir));
    }),
  };
}

/**
 * Serves one file of an approved package. The package digest in the URL must be the approved one, the package
 * must still validate, and the bytes sent are the bytes hashed and compared with the approval.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} pathname
 * @param {string} [galleryDir]
 */
export function serveInterfaceThemeFile(req, res, pathname, galleryDir = defaultGalleryDir()) {
  let match = FILE_ROUTE.exec(pathname);
  if (!match) {
    json(res, { error: 'Unknown interface theme file path.' }, 404);
    return;
  }
  let [, themeId, digest, name] = match;
  let refusal = localPageRefusal(req);
  if (refusal) {
    json(res, { error: refusal }, 403);
    return;
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    json(res, { error: 'Method not allowed for theme files.' }, 405);
    return;
  }
  let approval = readApprovals(galleryDir)[themeId];
  if (!approval || approval.packageDigest !== digest) {
    json(res, { error: 'This theme package is not approved.', reason: 'not-approved' }, 404);
    return;
  }
  if (name === 'theme.json' || !Object.hasOwn(approval.files, name)) {
    json(res, { error: 'This file is not part of the approved theme.', reason: 'file-not-listed' }, 404);
    return;
  }
  let pkg = inspectPackage(galleryDir, themeId);
  if (!pkg.ok) {
    json(res, { error: pkg.message, reason: pkg.reason }, 409);
    return;
  }
  if (pkg.packageDigest !== digest) {
    json(res, { error: 'The theme changed after it was approved.', reason: 'changed-since-approval' }, 409);
    return;
  }
  let read = readRegularFile(path.join(interfacesDir(galleryDir), themeId, name), PACKAGE_LIMITS.fileBytes);
  if (!read.ok) {
    json(res, { error: 'The theme file cannot be read.', reason: read.reason }, 409);
    return;
  }
  if (sha256(read.bytes) !== approval.files[name]) {
    json(res, { error: 'The theme file changed after approval.', reason: 'digest-mismatch-on-read' }, 409);
    return;
  }
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES[path.extname(name).toLowerCase()],
    'Content-Length': read.bytes.length,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(read.bytes);
}
