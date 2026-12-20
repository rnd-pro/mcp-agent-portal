#!/usr/bin/env node
// Stages the runtime the app bundle carries, so the app runs without an Agent Portal checkout or a Node.js install:
// src-tauri/runtime/agent-portal (the backend, its web build, production node_modules and the packages it runs)
// and src-tauri/runtime/node/bin/node. `npm run build` in desktop/ runs it before bundling; the checkout must be
// installed and built first (see ../README.md). The Node.js copied is the one running this script, or --node <path>.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATE_SCHEMA_VERSION } from '../../src/node/runtime-continuity/build-identity.js';
import {
  dependencyInventory,
  DESKTOP_PACKAGES,
  readJson,
  requireBundledDependencies,
  sha256,
  validateDesktopManifest,
} from '../../src/node/runtime-continuity/desktop-candidate-manifest.js';

let desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let portalDir = path.resolve(desktopDir, '..');
let runtimeDir = path.join(desktopDir, 'src-tauri', 'runtime');
let targetDir = path.join(runtimeDir, 'agent-portal');

let PORTAL_ENTRIES = [
  'index.js',
  'package.json',
  'bin',
  'src',
  'web',
  'dist/web',
  'demo',
];
let PACKAGES = DESKTOP_PACKAGES;
let SKIPPED_NAMES = new Set([
  '.git',
  '.github',
  '.bin',
  '.cache',
  '.DS_Store',
]);
let PRIVATE_NAMES = new Set(['.npmrc', '.aws', '.codex', '.agents', '.portal']);

function privateName(name) {
  return PRIVATE_NAMES.has(name) || name === '.env' || name.startsWith('.env.');
}

/**
 * @param {string} name
 * @returns {string | undefined}
 */
function option(name) {
  let index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
}

/**
 * @param {string} relative
 */
function required(relative) {
  if (!fs.existsSync(path.join(portalDir, relative))) {
    throw new Error(`${relative} is missing: install and build the checkout first (desktop/README.md)`);
  }
}

/**
 * The lockfile paths of a package's development-only dependencies, relative to the package.
 * @param {string} packageDir
 * @returns {Set<string>}
 */
function devDependencyPaths(packageDir) {
  let lockFile = path.join(packageDir, 'package-lock.json');
  if (!fs.existsSync(lockFile)) return new Set();
  let lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  return new Set(Object.entries(lock.packages || {})
    .filter(([, entry]) => entry.dev)
    .map(([key]) => key));
}

/**
 * Copies a folder of a package without the package's development-only dependencies. Symlinks are copied as their
 * targets: the bundler drops linked folders, and node_modules links the symbiote packages from packages/.
 * @param {string} packageDir
 * @param {string} relative
 * @param {string} to
 */
function copyProduction(packageDir, relative, to) {
  let devPaths = devDependencyPaths(packageDir);
  fs.cpSync(path.join(packageDir, relative), to, {
    recursive: true,
    dereference: true,
    filter: (source) => {
      if (SKIPPED_NAMES.has(path.basename(source))) return false;
      if (candidate && privateName(path.basename(source))) return false;
      if (candidate && packageDir === portalDir &&
        ['symbiote-ui', 'symbiote-engine'].includes(path.basename(source))) return false;
      return !devPaths.has(path.relative(packageDir, source).split(path.sep).join('/'));
    },
  });
}

/**
 * Copy only tracked source files for a candidate. Generated web assets are staged separately.
 * @param {string} root
 * @param {string} relative
 * @param {string} destination
 */
function copyTracked(root, relative, destination) {
  let files = execFileSync('git', ['-C', root, 'ls-files', '--cached', '-z', '--', relative],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).split('\0').filter(Boolean);
  if (!files.length) throw new Error(`No tracked source for ${relative}.`);
  for (let file of files) {
    if (file.split(path.sep).some(name => SKIPPED_NAMES.has(name) || privateName(name))) continue;
    let source = path.join(root, file);
    if (!fs.lstatSync(source).isFile()) throw new Error(`Unsupported source file: ${file}`);
    let target = path.join(destination, path.relative(relative, file));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    fs.chmodSync(target, fs.statSync(source).mode & 0o777);
  }
}

/**
 * @param {string} dir
 * @returns {number}
 */
function size(dir) {
  let total = 0;
  for (let entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) total += fs.statSync(path.join(entry.parentPath, entry.name)).size;
  }
  return total;
}

for (let relative of [
  'dist/web/index.html',
  'node_modules',
  ...PACKAGES.map((name) => `packages/${name}/package.json`),
  'packages/agent-pool-mcp/node_modules',
]) {
  required(relative);
}

let candidate = process.env.PORTAL_STAGE_IDENTITY ? JSON.parse(process.env.PORTAL_STAGE_IDENTITY) : null;
let node = fs.realpathSync(option('--node') || process.execPath);
if (candidate) {
  let head = execFileSync('git', ['-C', portalDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  let nodeHash = sha256(fs.readFileSync(node));
  let cargoHash = sha256(fs.readFileSync(path.join(desktopDir, 'src-tauri', 'Cargo.lock')));
  let desktopHash = sha256(fs.readFileSync(path.join(desktopDir, 'package-lock.json')));
  if (head !== candidate.commit || nodeHash !== candidate.node.sha256 ||
    sha256(fs.readFileSync(path.join(portalDir, 'package-lock.json'))) !== candidate.lockSha256 ||
    cargoHash !== candidate.build.cargoLockSha256 || desktopHash !== candidate.build.desktopLockSha256 ||
    process.versions.node !== candidate.node.version || process.arch !== candidate.arch ||
    process.platform !== candidate.platform || STATE_SCHEMA_VERSION !== candidate.stateSchema ||
    readJson(path.join(portalDir, 'package.json')).version !== candidate.version) {
    throw new Error('Selected candidate identity does not match the staging inputs.');
  }
}
fs.rmSync(runtimeDir, {
  recursive: true,
  force: true,
});
fs.mkdirSync(targetDir, { recursive: true });

for (let entry of PORTAL_ENTRIES) {
  if (candidate && entry !== 'dist/web') {
    if (fs.statSync(path.join(portalDir, entry)).isDirectory()) {
      copyTracked(portalDir, entry, path.join(targetDir, entry));
    } else {
      fs.copyFileSync(path.join(portalDir, entry), path.join(targetDir, entry));
    }
    continue;
  }
  fs.cpSync(path.join(portalDir, entry), path.join(targetDir, entry), {
    recursive: true,
    filter: (source) => !SKIPPED_NAMES.has(path.basename(source)),
  });
}
copyProduction(portalDir, 'node_modules', path.join(targetDir, 'node_modules'));
for (let name of PACKAGES) {
  let packageDir = path.join(portalDir, 'packages', name);
  let destination = path.join(targetDir, 'packages', name);
  if (!candidate) {
    copyProduction(packageDir, '.', destination);
    continue;
  }
  copyTracked(packageDir, '.', destination);
  if (['symbiote-ui', 'symbiote-engine'].includes(name)) {
    copyTracked(packageDir, '.', path.join(targetDir, 'node_modules', name));
  } else if (fs.existsSync(path.join(packageDir, 'node_modules'))) {
    copyProduction(packageDir, 'node_modules', path.join(destination, 'node_modules'));
  }
}

let nodeTarget = path.join(runtimeDir, 'node', 'bin', 'node');
fs.mkdirSync(path.dirname(nodeTarget), { recursive: true });
fs.copyFileSync(node, nodeTarget);
fs.chmodSync(nodeTarget, 0o755);

if (candidate) {
  fs.copyFileSync(path.join(portalDir, 'package-lock.json'), path.join(targetDir, 'package-lock.json'));
  let identity = { ...candidate, dependencies: dependencyInventory(targetDir) };
  validateDesktopManifest(identity);
  requireBundledDependencies(targetDir, identity.dependencies);
  fs.writeFileSync(path.join(targetDir, 'release.json'), `${JSON.stringify(identity, null, 2)}\n`);
}

let megabytes = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;
console.log(`staged Agent Portal (${megabytes(size(targetDir))}) and Node.js from ${node} (${megabytes(fs.statSync(nodeTarget).size)}) in ${runtimeDir}`);
