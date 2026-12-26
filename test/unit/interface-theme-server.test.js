import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const { inspectPackage, inspectAllPackages } = await import('../../src/node/server/interface-themes.js');
const {
  approveTheme,
  beginAttempt,
  confirmAttempt,
  abandonAttempt,
  readSelection,
  returnToStandard,
  selectionView,
  themeStatus,
} = await import('../../src/node/server/interface-theme-state.js');
const { createInterfaceThemeRoutes, serveInterfaceThemeFile } = await import('../../src/node/server/routes/interface-theme-routes.js');

const THEME = 'sample-theme';
let scratch;

function fakeRes() {
  let res = {
    statusCode: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(status, headers = {}) {
      res.statusCode = status;
      Object.assign(res.headers, headers);
    },
    setHeader(name, value) {
      res.headers[name] = value;
    },
    end(chunk = '') {
      res.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    },
    json() {
      return JSON.parse(res.body.toString('utf8'));
    },
  };
  return res;
}

function fakeReq(method, { body = null, headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  let stream = body === null ? Readable.from([]) : Readable.from([Buffer.from(JSON.stringify(body))]);
  return Object.assign(stream, {
    method,
    headers: body === null ? headers : { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers },
    socket: { remoteAddress },
  });
}

function writePackage(gallery, id, { manifest = {}, files = {} } = {}) {
  let dir = path.join(gallery, 'interfaces', id);
  fs.mkdirSync(dir, { recursive: true });
  let listed = manifest.files ?? ['main.js', 'theme.css'];
  let body = {
    contract: 1,
    id,
    name: 'Invented sample theme',
    version: '0.1.0',
    interfaceVersion: 1,
    entry: 'main.js',
    files: listed,
    ...manifest,
  };
  fs.writeFileSync(path.join(dir, 'theme.json'), JSON.stringify(body, null, 2));
  let contents = {
    'main.js': 'export default { mount() {} };\n',
    'theme.css': ':root { --invented: 1; }\n',
    ...files,
  };
  for (let [name, text] of Object.entries(contents)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

function digestOf(gallery, id) {
  return inspectPackage(gallery, id).packageDigest;
}

async function postJson(routes, route, body, headers) {
  let res = fakeRes();
  await routes[route](fakeReq('POST', { body, headers }), res);
  return res;
}

before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'interface-theme-test-'));
});

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

function freshGallery(name) {
  return path.join(scratch, name, 'theme-gallery');
}

describe('interface theme packages are validated before anything runs', () => {
  it('accepts a listed package and digests every file including the manifest', () => {
    let gallery = freshGallery('valid');
    writePackage(gallery, THEME);
    let pkg = inspectPackage(gallery, THEME);
    assert.equal(pkg.ok, true);
    assert.deepEqual(Object.keys(pkg.files).sort(), ['main.js', 'theme.css', 'theme.json']);
    assert.match(pkg.packageDigest, /^[0-9a-f]{64}$/);
  });

  it('refuses an extra file the manifest does not list', () => {
    let gallery = freshGallery('extra');
    let dir = writePackage(gallery, THEME);
    fs.writeFileSync(path.join(dir, 'extra.js'), 'export {};\n');
    assert.deepEqual(pick(inspectPackage(gallery, THEME)), { ok: false, reason: 'unlisted-entry' });
  });

  it('refuses a symbolic link in place of a listed file', () => {
    let gallery = freshGallery('symlink-file');
    let dir = writePackage(gallery, THEME, { manifest: { files: ['main.js', 'theme.css', 'link.js'] } });
    fs.writeFileSync(path.join(scratch, 'outside.js'), 'export {};\n');
    fs.symlinkSync(path.join(scratch, 'outside.js'), path.join(dir, 'link.js'));
    assert.deepEqual(pick(inspectPackage(gallery, THEME)), { ok: false, reason: 'symlink-refused' });
  });

  it('refuses a theme folder that is a symbolic link', () => {
    let gallery = freshGallery('symlink-folder');
    let real = writePackage(freshGallery('symlink-folder-source'), THEME);
    fs.mkdirSync(path.join(gallery, 'interfaces'), { recursive: true });
    fs.symlinkSync(real, path.join(gallery, 'interfaces', THEME));
    assert.deepEqual(pick(inspectPackage(gallery, THEME)), { ok: false, reason: 'symlink-refused' });
  });

  it('refuses a listed name that escapes the folder', () => {
    let gallery = freshGallery('escape');
    writePackage(gallery, THEME, { manifest: { files: ['main.js', '../escape.js'] } });
    assert.deepEqual(pick(inspectPackage(gallery, THEME)), { ok: false, reason: 'invalid-file-name' });
  });

  it('refuses an SVG file', () => {
    let gallery = freshGallery('svg');
    writePackage(gallery, THEME, { manifest: { files: ['main.js', 'icon.svg'] }, files: { 'icon.svg': '<svg/>' } });
    assert.deepEqual(pick(inspectPackage(gallery, THEME)), { ok: false, reason: 'svg-refused' });
  });

  it('refuses an entry that is not a listed .js file', () => {
    let gallery = freshGallery('entry');
    writePackage(gallery, THEME, { manifest: { entry: 'theme.css' } });
    assert.deepEqual(pick(inspectPackage(gallery, THEME)), { ok: false, reason: 'entry-not-listed' });
  });

  it('a missing folder creates nothing and reports the reason', () => {
    let gallery = freshGallery('none');
    assert.deepEqual(pick(inspectPackage(gallery, THEME)), { ok: false, reason: 'folder-missing' });
    assert.deepEqual(inspectAllPackages(gallery), []);
    assert.equal(fs.existsSync(gallery), false);
  });
});

describe('approval is recorded for the package the owner reviewed', () => {
  it('refuses approval of an outdated digest', () => {
    let gallery = freshGallery('outdated');
    let dir = writePackage(gallery, THEME);
    let reviewed = digestOf(gallery, THEME);
    fs.writeFileSync(path.join(dir, 'theme.css'), ':root { --invented: 2; }\n');
    assert.equal(approveTheme(gallery, THEME, reviewed).reason, 'package-digest-mismatch');
    assert.equal(themeStatus(gallery, THEME).status, 'needs-approval');
  });

  it('writes the approval file with private permissions', () => {
    let gallery = freshGallery('mode');
    writePackage(gallery, THEME);
    assert.equal(approveTheme(gallery, THEME, digestOf(gallery, THEME)).ok, true);
    let mode = fs.statSync(path.join(gallery, 'approvals.json')).mode & 0o777;
    assert.equal(mode, 0o600);
  });
});

describe('approved files are served only when their bytes match the approval', () => {
  it('refuses an unapproved package', () => {
    let gallery = freshGallery('unapproved');
    writePackage(gallery, THEME);
    let res = fakeRes();
    serveInterfaceThemeFile(fakeReq('GET'), res, `/interface-themes/${THEME}/${digestOf(gallery, THEME)}/main.js`, gallery);
    assert.equal(res.statusCode, 404);
    assert.equal(res.json().reason, 'not-approved');
  });

  it('serves an approved file with fixed headers and the approved bytes', () => {
    let gallery = freshGallery('served');
    writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    approveTheme(gallery, THEME, digest);
    let res = fakeRes();
    serveInterfaceThemeFile(fakeReq('GET'), res, `/interface-themes/${THEME}/${digest}/main.js`, gallery);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['Content-Type'], 'text/javascript; charset=utf-8');
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(res.body.toString('utf8'), 'export default { mount() {} };\n');
  });

  it('refuses every file once one byte of the package changed', () => {
    let gallery = freshGallery('one-byte');
    let dir = writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    approveTheme(gallery, THEME, digest);
    fs.writeFileSync(path.join(dir, 'main.js'), 'export default { mount() {} };\n;');
    assert.equal(themeStatus(gallery, THEME).status, 'changed');
    let res = fakeRes();
    serveInterfaceThemeFile(fakeReq('GET'), res, `/interface-themes/${THEME}/${digest}/main.js`, gallery);
    assert.equal(res.statusCode, 409);
    assert.equal(res.json().reason, 'changed-since-approval');
  });

  it('refuses a file the approval does not list and the manifest itself', () => {
    let gallery = freshGallery('not-listed');
    writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    approveTheme(gallery, THEME, digest);
    for (let name of ['theme.json', 'other.js']) {
      let res = fakeRes();
      serveInterfaceThemeFile(fakeReq('GET'), res, `/interface-themes/${THEME}/${digest}/${name}`, gallery);
      assert.equal(res.statusCode, 404, name);
    }
  });

  it('removing the approval refuses the next load', async () => {
    let gallery = freshGallery('revoke');
    writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    approveTheme(gallery, THEME, digest);
    let routes = createInterfaceThemeRoutes({ galleryDir: gallery });
    let res = await postJson(routes, 'POST /api/interface-themes/revoke', { id: THEME });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().removed, true);
    let served = fakeRes();
    serveInterfaceThemeFile(fakeReq('GET'), served, `/interface-themes/${THEME}/${digest}/main.js`, gallery);
    assert.equal(served.statusCode, 404);
  });
});

describe('access to theme routes is limited to the local portal page', () => {
  it('refuses a read from another machine', async () => {
    let gallery = freshGallery('remote-read');
    let routes = createInterfaceThemeRoutes({ galleryDir: gallery });
    let res = fakeRes();
    await routes['GET /api/interface-themes'](fakeReq('GET', { remoteAddress: '192.168.1.20' }), res);
    assert.equal(res.statusCode, 403);
  });

  it('refuses a cross-site read', async () => {
    let gallery = freshGallery('cross-site');
    let routes = createInterfaceThemeRoutes({ galleryDir: gallery });
    let res = fakeRes();
    await routes['GET /api/interface-themes'](fakeReq('GET', { headers: { 'sec-fetch-site': 'cross-site' } }), res);
    assert.equal(res.statusCode, 403);
  });

  it('refuses a write without the page headers an agent script does not send', async () => {
    let gallery = freshGallery('no-headers');
    writePackage(gallery, THEME);
    let routes = createInterfaceThemeRoutes({ galleryDir: gallery });
    let req = Readable.from([Buffer.from(JSON.stringify({ id: THEME, packageDigest: digestOf(gallery, THEME) }))]);
    Object.assign(req, { method: 'POST', headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } });
    let res = fakeRes();
    await routes['POST /api/interface-themes/approve'](req, res);
    assert.equal(res.statusCode, 403);
    assert.equal(themeStatus(gallery, THEME).status, 'needs-approval');
  });
});

describe('the selection and the start attempt survive restarts and never clear another window', () => {
  it('an unfinished attempt gives the standard interface on a new server instance', () => {
    let gallery = freshGallery('unfinished');
    writePackage(gallery, THEME);
    approveTheme(gallery, THEME, digestOf(gallery, THEME));
    assert.equal(beginAttempt(gallery, THEME, digestOf(gallery, THEME)).ok, true);
    createInterfaceThemeRoutes({ galleryDir: gallery });
    let selection = readSelection(gallery);
    assert.equal(selection.selected, null);
    assert.equal(selection.attempt, null);
    assert.equal(selection.notice.reason, 'previous-start-unfinished');
  });

  it('a theme that did not finish is not started again until selected again', () => {
    let gallery = freshGallery('reselect');
    writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    approveTheme(gallery, THEME, digest);
    beginAttempt(gallery, THEME, digest);
    createInterfaceThemeRoutes({ galleryDir: gallery });
    assert.equal(readSelection(gallery).selected, null);
    assert.equal(beginAttempt(gallery, THEME, digest).ok, true);
  });

  it('a missing package keeps its selection and reports the reason', () => {
    let gallery = freshGallery('missing');
    writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    approveTheme(gallery, THEME, digest);
    let attempt = beginAttempt(gallery, THEME, digest);
    confirmAttempt(gallery, attempt.attemptId);
    fs.rmSync(path.join(gallery, 'interfaces', THEME), { recursive: true });
    let view = selectionView(gallery);
    assert.equal(view.selectedStatus.status, 'missing');
    assert.equal(view.selectedStatus.reason, 'folder-missing');
  });

  it('a second window cannot clear or confirm the open attempt', () => {
    let gallery = freshGallery('two-windows');
    writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    approveTheme(gallery, THEME, digest);
    let first = beginAttempt(gallery, THEME, digest);
    assert.equal(beginAttempt(gallery, THEME, digest).reason, 'another-start-open');
    assert.equal(confirmAttempt(gallery, 'not-my-attempt').reason, 'attempt-not-open');
    assert.equal(abandonAttempt(gallery, 'not-my-attempt').reason, 'attempt-not-open');
    assert.notEqual(readSelection(gallery).attempt, null);
    assert.equal(confirmAttempt(gallery, first.attemptId).ok, true);
    assert.equal(readSelection(gallery).attempt, null);
  });

  it('a failed start returns to the standard interface with a notice', () => {
    let gallery = freshGallery('failed-start');
    writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    approveTheme(gallery, THEME, digest);
    let attempt = beginAttempt(gallery, THEME, digest);
    assert.equal(abandonAttempt(gallery, attempt.attemptId).ok, true);
    let selection = readSelection(gallery);
    assert.equal(selection.selected, null);
    assert.equal(selection.notice.reason, 'theme-start-failed');
  });

  it('the owner return to standard clears the selection and any open attempt', () => {
    let gallery = freshGallery('standard');
    writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    approveTheme(gallery, THEME, digest);
    beginAttempt(gallery, THEME, digest);
    let result = returnToStandard(gallery);
    assert.equal(result.clearedAttemptThemeId, THEME);
    assert.deepEqual(readSelection(gallery), { selected: null, attempt: null, notice: null });
  });

  it('reading a gallery without a state file writes nothing', () => {
    let gallery = freshGallery('read-only');
    createInterfaceThemeRoutes({ galleryDir: gallery });
    assert.equal(selectionView(gallery).selected, null);
    assert.equal(fs.existsSync(path.join(gallery, 'selection.json')), false);
  });
});

describe('damaged state files never block the way back and approve nothing', () => {
  it('the return to standard succeeds on a damaged selection file and keeps the damaged file aside', () => {
    let gallery = freshGallery('damaged-selection');
    fs.mkdirSync(gallery, { recursive: true });
    fs.writeFileSync(path.join(gallery, 'selection.json'), '{not json');
    let result = returnToStandard(gallery);
    assert.equal(result.ok, true);
    assert.equal(fs.existsSync(path.join(gallery, 'selection.json')), false);
    let kept = fs.readdirSync(gallery).filter((name) => name.startsWith('selection.json.damaged-'));
    assert.equal(kept.length, 1);
    assert.equal(fs.readFileSync(path.join(gallery, kept[0]), 'utf8'), '{not json');
  });

  it('a damaged approvals file approves nothing and is kept aside', () => {
    let gallery = freshGallery('damaged-approvals');
    writePackage(gallery, THEME);
    let digest = digestOf(gallery, THEME);
    fs.mkdirSync(gallery, { recursive: true });
    fs.writeFileSync(path.join(gallery, 'approvals.json'), '[oops');
    assert.equal(themeStatus(gallery, THEME).status, 'needs-approval');
    assert.equal(beginAttempt(gallery, THEME, digest).ok, false);
    let kept = fs.readdirSync(gallery).filter((name) => name.startsWith('approvals.json.damaged-'));
    assert.equal(kept.length, 1);
  });
});

function pick(result) {
  return { ok: result.ok, reason: result.reason };
}
