#!/usr/bin/env node
// Stages the runtime the app bundle carries, so the app runs without an Agent Portal checkout or a Node.js install:
// src-tauri/runtime/agent-portal (the backend, its web build, production node_modules and the packages it runs)
// and src-tauri/runtime/node/bin/node. `npm run build` in desktop/ runs it before bundling; the checkout must be
// installed and built first (see ../README.md). The Node.js copied is the one running this script, or --node <path>.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
let PACKAGES = [
  'agent-pool-mcp',
  'project-graph-mcp',
  'symbiote-ui',
  'symbiote-engine',
];
let SKIPPED_NAMES = new Set([
  '.git',
  '.github',
  '.bin',
  '.cache',
  '.DS_Store',
]);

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
      return !devPaths.has(path.relative(packageDir, source).split(path.sep).join('/'));
    },
  });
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

let node = fs.realpathSync(option('--node') || process.execPath);
fs.rmSync(runtimeDir, {
  recursive: true,
  force: true,
});

for (let entry of PORTAL_ENTRIES) {
  fs.cpSync(path.join(portalDir, entry), path.join(targetDir, entry), {
    recursive: true,
    filter: (source) => !SKIPPED_NAMES.has(path.basename(source)),
  });
}
copyProduction(portalDir, 'node_modules', path.join(targetDir, 'node_modules'));
for (let name of PACKAGES) {
  copyProduction(path.join(portalDir, 'packages', name), '.', path.join(targetDir, 'packages', name));
}

let nodeTarget = path.join(runtimeDir, 'node', 'bin', 'node');
fs.mkdirSync(path.dirname(nodeTarget), { recursive: true });
fs.copyFileSync(node, nodeTarget);
fs.chmodSync(nodeTarget, 0o755);

let megabytes = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;
console.log(`staged Agent Portal (${megabytes(size(targetDir))}) and Node.js from ${node} (${megabytes(fs.statSync(nodeTarget).size)}) in ${runtimeDir}`);
