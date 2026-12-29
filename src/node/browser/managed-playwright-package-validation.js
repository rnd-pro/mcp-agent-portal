import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {string} root
 * @param {{ version?: string, browserRevision?: string }} manifest
 * @param {string | undefined} managedRoot
 * @param {string} version
 * @param {string} browserRevision
 * @returns {boolean}
 */
export function packageContractReady(root, manifest, managedRoot, version, browserRevision) {
  try {
    let packageRoot = managedPackageRoot(root, managedRoot);
    if (!packageRoot) return false;
    let nodeModulesRoot = path.join(packageRoot, 'node_modules');
    if (fs.realpathSync(nodeModulesRoot) !== nodeModulesRoot) return false;
    let playwrightRoot = path.join(nodeModulesRoot, 'playwright');
    let coreRoot = path.join(nodeModulesRoot, 'playwright-core');
    if (fs.realpathSync(playwrightRoot) !== playwrightRoot
      || fs.realpathSync(coreRoot) !== coreRoot
      || !packageTreeIsSafe(playwrightRoot)
      || !packageTreeIsSafe(coreRoot)) return false;

    let playwrightPackage = readManagedPackage(playwrightRoot);
    let corePackage = readManagedPackage(coreRoot);
    return validPackageContract(playwrightPackage, corePackage, manifest, version, browserRevision)
      && [
        [playwrightRoot, 'index.mjs'],
        [playwrightRoot, 'index.js'],
        [playwrightRoot, 'cli.js'],
        [playwrightRoot, path.join('lib', 'program.js')],
        [coreRoot, 'index.mjs'],
        [coreRoot, 'index.js'],
      ].every(([packageDirectory, relativePath]) => readableManagedFile(packageDirectory, relativePath));
  } catch {
    return false;
  }
}

function managedPackageRoot(root, managedRoot) {
  if (!managedRoot || path.resolve(path.dirname(root)) !== path.resolve(managedRoot)) return null;
  let expectedRoot = path.join(fs.realpathSync(managedRoot), path.basename(path.resolve(root)));
  let actualRoot = fs.realpathSync(root);
  return actualRoot === expectedRoot ? actualRoot : null;
}

function readManagedPackage(packageRoot) {
  let packageFile = path.join(packageRoot, 'package.json');
  if (!readableManagedFile(packageRoot, 'package.json')) return null;
  return JSON.parse(fs.readFileSync(packageFile, 'utf8'));
}

function readableManagedFile(packageRoot, relativePath) {
  let target = path.resolve(packageRoot, relativePath);
  if (!pathIsWithin(packageRoot, target)) return false;
  let stat = fs.lstatSync(target);
  if (!stat.isFile() || fs.realpathSync(target) !== target) return false;
  fs.accessSync(target, fs.constants.R_OK);
  return true;
}

function packageTreeIsSafe(packageRoot) {
  let pending = [packageRoot];
  while (pending.length) {
    let directory = pending.pop();
    if (fs.existsSync(path.join(directory, 'node_modules', 'playwright-core'))) return false;
    for (let entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) {
        let child = path.join(directory, entry.name);
        pending.push(child);
      } else if (!entry.isFile()) {
        return false;
      }
    }
  }
  return true;
}

function validPackageContract(playwrightPackage, corePackage, manifest, version, browserRevision) {
  return matchesPlaywrightManifest(playwrightPackage, version)
    && matchesCoreManifest(corePackage, version)
    && manifest?.version === version
    && manifest.browserRevision === browserRevision;
}

function matchesPlaywrightManifest(packageManifest, version) {
  let exports = packageManifest?.exports?.['.'];
  return packageManifest?.name === 'playwright'
    && packageManifest.version === version
    && packageManifest.main === 'index.js'
    && packageManifest.dependencies?.['playwright-core'] === version
    && exports?.import === './index.mjs'
    && exports?.require === './index.js'
    && exports?.default === './index.js';
}

function matchesCoreManifest(packageManifest, version) {
  let exports = packageManifest?.exports?.['.'];
  return packageManifest?.name === 'playwright-core'
    && packageManifest.version === version
    && exports?.import === './index.mjs'
    && exports?.require === './index.js'
    && exports?.default === './index.js';
}

/**
 * @param {string} parent
 * @param {string} target
 * @returns {boolean}
 */
export function pathIsWithin(parent, target) {
  let relative = path.relative(parent, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}
