import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { copyProduction } from '../../desktop/scripts/stage-portal.mjs';
import {
  DESKTOP_PACKAGES,
  dependencyInventory,
  readJson,
  requireBundledDependencies,
  sha256,
  validateDesktopManifest,
} from '../../src/node/runtime-continuity/desktop-candidate-manifest.js';
import { readBuildIdentity, STATE_SCHEMA_VERSION } from '../../src/node/runtime-continuity/build-identity.js';
import { verifyPortalWebBuild } from './portal-web-build.js';
import { provisionTrust, publishFixtureRelease, writeReleases } from './desktop-release-channel.js';

const APP = 'Agent Portal.app';
const SKIP = new Set(['.git', '.github', 'node_modules', '.DS_Store']);
const DEFAULT_LAUNCHER = '#!/bin/sh\nexit 1\n';
const NOTES = 'Fixture Development release for the #164 update check.';
const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>rehearsal-app</string></dict></plist>
`;
/* Runs one product operation inside the installed app's own bundled Node and prints one JSON line. */
const CHILD = `
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const request = JSON.parse(process.argv[1]);
const base = path.join(request.portal, 'src', 'node', 'runtime-continuity');
const { discoverDevelopment, verifyDesktopCandidate } = await import(pathToFileURL(path.join(base, 'desktop-candidate.js')).href);
const { commitOnMain } = await import(pathToFileURL(path.join(base, 'development-releases.js')).href);
let result;
try {
  let value;
  if (request.op === 'discover') value = await discoverDevelopment(request.stateDir);
  else if (request.op === 'stage') value = await discoverDevelopment(request.stateDir, request.expected);
  else if (request.op === 'verify') value = await verifyDesktopCandidate({ stateDir: request.stateDir, digest: request.digest });
  else if (request.op === 'commit') value = await commitOnMain(request.commit);
  else throw new Error('Unknown fixture operation.');
  result = { ok: true, value };
} catch (error) {
  result = { ok: false, error: error.message };
}
console.log(JSON.stringify(result));
`;

/** @param {string} file */
function fileHash(file) {
  return sha256(fs.readFileSync(file));
}

/**
 * @param {string} repo
 * @param {string} name
 */
function gitlink(repo, name) {
  return execFileSync('git', ['ls-tree', 'HEAD', `packages/${name}`], { cwd: repo, encoding: 'utf8' }).split(/\s+/)[2];
}

/**
 * @param {string} from
 * @param {string} to
 */
function copyTree(from, to) {
  fs.cpSync(from, to, { recursive: true, filter: file => !SKIP.has(path.basename(file)) });
}

/**
 * Builds a complete, bootable `Agent Portal.app` folder from a checkout with its own real dependency folders.
 * It is not signed: signing and publication belong to desktop-release-channel.js.
 * @param {{repo: string, deps: string, app: string, commit: string, version: string, launcher?: string}} options
 */
export function buildFixtureApp({ repo, deps, app, commit, version, launcher = DEFAULT_LAUNCHER }) {
  if (path.basename(app) !== APP) throw new Error(`App folder must be named "${APP}", got "${path.basename(app)}"`);
  verifyPortalWebBuild(path.join(repo, 'dist/web'));
  let contents = path.join(app, 'Contents');
  let runtime = path.join(contents, 'Resources', 'runtime');
  let portal = path.join(runtime, 'agent-portal');
  let node = path.join(runtime, 'node', 'bin', 'node');
  for (let dir of [path.join(contents, 'MacOS'), path.dirname(node), portal]) fs.mkdirSync(dir, { recursive: true });
  execFileSync('cp', ['-c', fs.realpathSync(process.execPath), node]);
  for (let entry of ['LICENSE', 'index.js', 'package.json', 'package-lock.json', 'bin', 'src', 'web', 'demo', 'dist/web']) {
    copyTree(path.join(repo, entry), path.join(portal, entry));
  }
  for (let name of DESKTOP_PACKAGES) copyTree(path.join(repo, 'packages', name), path.join(portal, 'packages', name));
  copyProduction(deps, 'node_modules', path.join(portal, 'node_modules'), null, deps);
  for (let name of ['symbiote-ui', 'symbiote-engine']) {
    let target = path.join(portal, 'node_modules', name);
    fs.rmSync(target, { recursive: true, force: true });
    copyTree(path.join(repo, 'packages', name), target);
  }
  for (let name of ['agent-pool-mcp', 'project-graph-mcp']) {
    copyProduction(path.join(deps, 'packages', name), 'node_modules', path.join(portal, 'packages', name, 'node_modules'), null, deps);
  }
  let pkgPath = path.join(portal, 'package.json');
  let pkg = readJson(pkgPath);
  pkg.version = version;
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  let identity = {
    format: 1,
    commit,
    version,
    stateSchema: STATE_SCHEMA_VERSION,
    schema: { min: 1, max: STATE_SCHEMA_VERSION },
    platform: 'darwin',
    arch: process.arch,
    node: { version: process.versions.node, sha256: fileHash(node) },
    build: {
      rust: 'rustc synthetic',
      cargoLockSha256: fileHash(path.join(repo, 'desktop/src-tauri/Cargo.lock')),
      desktopLockSha256: fileHash(path.join(repo, 'desktop/package-lock.json')),
    },
    lockSha256: fileHash(path.join(portal, 'package-lock.json')),
    packages: Object.fromEntries(DESKTOP_PACKAGES.map(name => [name, {
      version: readJson(path.join(portal, 'packages', name, 'package.json')).version,
      commit: gitlink(repo, name),
      lockSha256: fileHash(path.join(portal, 'packages', name, 'package-lock.json')),
    }])),
    dependencies: dependencyInventory(portal),
  };
  validateDesktopManifest(identity);
  requireBundledDependencies(portal, identity.dependencies);
  fs.writeFileSync(path.join(portal, 'release.json'), `${JSON.stringify(identity)}\n`);
  fs.writeFileSync(path.join(contents, 'Info.plist'), PLIST);
  fs.writeFileSync(path.join(contents, 'MacOS', 'rehearsal-app'), launcher, { mode: 0o755 });
  return identity;
}

/** @param {string} dir */
function sizeOf(dir) {
  let total = 0;
  for (let entry of fs.readdirSync(dir, { withFileTypes: true })) {
    let full = path.join(dir, entry.name);
    total += entry.isDirectory() ? sizeOf(full) : fs.lstatSync(full).size;
  }
  return total;
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let options = { deps: '', out: '', keep: false, check: false };
  for (let index = 0; index < argv.length; index++) {
    let arg = argv[index];
    if (arg === '--deps') options.deps = argv[++index];
    else if (arg === '--out') options.out = argv[++index];
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--check') options.check = true;
    else throw new Error(`Unknown option "${arg}". Supported: --deps, --out, --keep, --check`);
  }
  if (!options.deps) throw new Error('Missing --deps <checkout with node_modules>.');
  return options;
}

/**
 * @param {string} label
 * @param {boolean} ok
 * @param {string} [detail]
 */
function report(label, ok, detail = '') {
  console.log(`${ok ? 'ok' : 'FAIL'} ${label}${detail ? `: ${detail}` : ''}`);
  return ok;
}

/**
 * @param {{node: string, portal: string, stateDir: string, env: NodeJS.ProcessEnv, preload: string}} context
 * @param {Record<string, unknown>} request
 * @returns {{ok: boolean, value?: unknown, error?: string}}
 */
function ask(context, request) {
  let output = execFileSync(context.node, [
    '--import', pathToFileURL(context.preload).href,
    '--input-type=module',
    '-e', CHILD,
    '--',
    JSON.stringify({ portal: context.portal, stateDir: context.stateDir, ...request }),
  ], { env: context.env, encoding: 'utf8' });
  return JSON.parse(output.trim().split('\n').pop());
}

/**
 * @param {string} dir
 * @param {string[]} names
 * @returns {Map<string, Buffer>}
 */
function snapshot(dir, names) {
  return new Map(names.map(name => [name, fs.readFileSync(path.join(dir, name))]));
}

/**
 * @param {string} dir
 * @param {Map<string, Buffer>} saved
 */
function restore(dir, saved) {
  for (let [name, bytes] of saved) fs.writeFileSync(path.join(dir, name), bytes);
}

/**
 * @param {string} file
 */
function flipMiddleByte(file) {
  let bytes = fs.readFileSync(file);
  bytes[Math.floor(bytes.length / 2)] ^= 0x01;
  fs.writeFileSync(file, bytes);
}

/**
 * Runs the product's real discovery, staging and verification against the published fixture.
 * @param {{out: string, repo: string, installedApp: string, nextApp: string, nextCommit: string, nextVersion: string}} options
 * @returns {Promise<boolean>}
 */
async function runChecks({ out, repo, installedApp, nextApp, nextCommit, nextVersion }) {
  let release = path.join(out, 'release');
  let stateDir = path.join(out, 'state');
  let home = path.join(out, 'home');
  let tmp = path.join(out, 'tmp');
  for (let dir of [home, tmp]) fs.mkdirSync(dir, { recursive: true });
  let key = crypto.generateKeyPairSync('ed25519');
  let published = await publishFixtureRelease({ app: nextApp, dir: release, privateKey: key.privateKey, notes: NOTES });
  provisionTrust(stateDir, key.publicKey);
  let context = {
    node: path.join(installedApp, 'Contents', 'Resources', 'runtime', 'node', 'bin', 'node'),
    portal: path.join(installedApp, 'Contents', 'Resources', 'runtime', 'agent-portal'),
    preload: path.join(repo, 'scripts', 'diagnostics', 'desktop-release-preload.mjs'),
    stateDir,
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, PORTAL_FIXTURE_RELEASE_DIR: release },
  };
  let stagedRoot = path.join(stateDir, 'runtime-continuity', 'desktop-updates', 'staged');
  let ok = true;
  let check = (label, pass, detail) => {
    ok = report(label, pass, detail) && ok;
  };

  let a = ask(context, { op: 'discover' });
  let offer = a.ok ? a.value : null;
  check('a discoverDevelopment returns version, commit, digest and notes',
    a.ok && offer?.version === nextVersion && offer.commit === nextCommit &&
    offer.digest === published.digest && offer.notes === NOTES,
    a.ok ? JSON.stringify(offer) : a.error);

  let b1 = ask(context, { op: 'commit', commit: nextCommit });
  let b0 = ask(context, { op: 'commit', commit: '0'.repeat(40) });
  check('b commitOnMain true for the candidate and false for 40 zeros',
    b1.ok && b1.value === true && b0.ok && b0.value === false,
    `candidate=${JSON.stringify(b1)} zeros=${JSON.stringify(b0)}`);

  let c = ask(context, { op: 'stage', expected: offer });
  let stagedApp = c.ok ? c.value.appPath : '';
  let stagedUnder = path.join(stagedRoot, published.digest) + path.sep;
  check('c discoverDevelopment with expected stages under staged/<digest>',
    c.ok && stagedApp.startsWith(stagedUnder) && fs.existsSync(stagedApp),
    c.ok ? stagedApp : c.error);

  let d = ask(context, { op: 'verify', digest: published.digest });
  check('d verifyDesktopCandidate passes the staged candidate', d.ok, d.ok ? stagedApp : d.error);

  let savedE = snapshot(release, ['candidate.sig', 'releases.json']);
  let wrong = crypto.generateKeyPairSync('ed25519');
  let manifestBytes = fs.readFileSync(path.join(release, 'candidate.json'));
  fs.writeFileSync(path.join(release, 'candidate.sig'),
    `${crypto.sign(null, manifestBytes, wrong.privateKey).toString('base64')}\n`);
  writeReleases(release, nextVersion);
  let e1 = ask(context, { op: 'discover' });
  let e2 = ask(context, { op: 'stage', expected: offer });
  restore(release, savedE);
  check('e second-key signature without expected yields null',
    e1.ok && e1.value === null, e1.ok ? JSON.stringify(e1.value) : e1.error);
  check('e second-key signature with expected is refused',
    !e2.ok && e2.error === 'Invalid desktop signature.', e2.ok ? 'accepted' : e2.error);

  let savedF = snapshot(release, ['candidate.zip']);
  flipMiddleByte(path.join(release, 'candidate.zip'));
  let f = ask(context, { op: 'stage', expected: offer });
  restore(release, savedF);
  check('f one flipped byte of candidate.zip is refused with expected',
    !f.ok && f.error === 'Desktop payload does not match.', f.ok ? 'accepted' : f.error);

  let savedG = snapshot(release, ['candidate.json']);
  flipMiddleByte(path.join(release, 'candidate.json'));
  let g = ask(context, { op: 'stage', expected: offer });
  restore(release, savedG);
  check('g one flipped byte of candidate.json is refused with expected',
    !g.ok && g.error === 'Development metadata does not match GitHub.', g.ok ? 'accepted' : g.error);

  let licenseFile = path.join(stagedApp, 'Contents', 'Resources', 'runtime', 'agent-portal', 'LICENSE');
  let savedH = fs.readFileSync(licenseFile);
  flipMiddleByte(licenseFile);
  let h = ask(context, { op: 'verify', digest: published.digest });
  fs.writeFileSync(licenseFile, savedH);
  check('h one flipped byte of a staged file is refused by verifyDesktopCandidate',
    !h.ok, h.ok ? 'accepted a changed file' : h.error);

  let leftovers = fs.readdirSync(stagedRoot).filter(name => name.startsWith('.incoming-'));
  check('i no .incoming- folder is left in staged', leftovers.length === 0, leftovers.join(',') || 'none');
  return ok;
}

/** @param {string[]} argv */
export async function main(argv) {
  let options = parseArgs(argv);
  let repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  let deps = path.resolve(options.deps);
  let out = options.out
    ? path.resolve(options.out)
    : fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'agent-portal-164-fixture-'));
  fs.mkdirSync(out, { recursive: true });
  out = fs.realpathSync(out);
  let version = readJson(path.join(repo, 'package.json')).version;
  let head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  let dirty = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim().length > 0;
  console.log(`source dirty=${dirty}`);
  let plan = [
    { dir: 'installed', commit: head, version },
    { dir: 'next', commit: sha256('next').slice(0, 40), version: `${version}.1` },
  ];
  let ok = true;
  let apps = {};
  try {
    for (let { dir, commit, version: built } of plan) {
      let app = path.join(out, dir, APP);
      let identity = buildFixtureApp({ repo, deps, app, commit, version: built });
      apps[dir] = app;
      let portal = path.join(app, 'Contents', 'Resources', 'runtime', 'agent-portal');
      let node = path.join(app, 'Contents', 'Resources', 'runtime', 'node', 'bin', 'node');
      console.log(`built ${commit} ${built} deps=${Object.keys(identity.dependencies).length} bytes=${sizeOf(app)}`);
      let read = readBuildIdentity(portal);
      ok = report(`${dir} commit matches`, read.commit === commit) && ok;
      ok = report(`${dir} version matches`, read.version === built) && ok;
      let runs = execFileSync(node, ['--version'], { encoding: 'utf8' }).trim();
      ok = report(`${dir} bundled node runs (${runs})`, runs.startsWith('v')) && ok;
    }
    if (options.check) {
      ok = await runChecks({
        out,
        repo,
        installedApp: apps.installed,
        nextApp: apps.next,
        nextCommit: plan[1].commit,
        nextVersion: plan[1].version,
      }) && ok;
    }
  } finally {
    if (!options.keep) fs.rmSync(out, { recursive: true, force: true });
  }
  if (!ok) process.exitCode = 1;
  return ok;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
