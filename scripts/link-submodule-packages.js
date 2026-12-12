// Links the symbiote-ui and symbiote-engine submodules into node_modules, so Node imports, the esbuild bundle,
// the web server and the tests resolve the same pinned checkout the demo build copies.
import { lstat, mkdir, readlink, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let submodulePackages = [
  'symbiote-ui',
  'symbiote-engine',
];

/**
 * @param {string} filePath
 */
async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} name
 */
async function linkPackage(name) {
  let target = path.join('..', 'packages', name);
  let linkPath = path.join(repoRoot, 'node_modules', name);
  if (!await exists(path.join(repoRoot, 'packages', name, 'package.json'))) {
    console.warn(`[link-submodule-packages] packages/${name} is not checked out; run npm run submodules`);
    return;
  }
  let current = await lstat(linkPath).catch(() => null);
  if (current?.isSymbolicLink() && await readlink(linkPath) === target) return;
  if (current) await rm(linkPath, { recursive: true, force: true });
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(target, linkPath, 'dir');
}

for (let name of submodulePackages) {
  await linkPackage(name);
}
