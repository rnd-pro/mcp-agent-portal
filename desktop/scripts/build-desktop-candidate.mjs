#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DESKTOP_PACKAGES,
  fileSha256,
  readJson,
  validateCandidateManifest,
  validateDesktopManifest,
  validVersion,
} from '../../src/node/runtime-continuity/desktop-candidate-manifest.js';
import { builderPaths, checkTree, contentCheck, encodedRustFlags } from './candidate-content.mjs';
import { validateDesktopArchive, verifyDesktopTree } from '../../src/node/runtime-continuity/desktop-candidate-archive.js';
import { STATE_SCHEMA_VERSION } from '../../src/node/runtime-continuity/build-identity.js';

const MANIFEST_LIMIT = 32 * 1024 * 1024;

let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let desktop = path.join(root, 'desktop');
let names = [
  '--commit', '--reviewed-commit', '--version', '--arch', '--node-version', '--node-sha256',
  '--schema-min', '--schema-max', '--rust-version', '--notes', '--output',
];

/** @returns {Record<string, string>} */
function options() {
  let args = process.argv.slice(2);
  let result = {};
  for (let i = 0; i < args.length; i += 2) {
    let name = args[i];
    let value = args[i + 1];
    if (!names.includes(name) || !value || name in result || value.startsWith('--')) {
      throw new Error('Provide each candidate option exactly once.');
    }
    result[name] = value;
  }
  if (names.some(name => !result[name])) throw new Error(`Required options: ${names.join(' ')}`);
  return result;
}

/**
 * @param {string[]} args
 * @param {string} [cwd]
 * @returns {string}
 */
function git(args, cwd = root) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * @param {string} commit
 * @returns {void}
 */
function cleanSource(commit) {
  if (git(['rev-parse', 'HEAD']) !== commit ||
    git(['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'])) {
    throw new Error('Use a clean dedicated checkout at the selected commit.');
  }
  if (git(['ls-files', '--others', '--ignored', '--exclude-standard', '--', 'src', 'web', 'bin', 'demo'])) {
    throw new Error('Ignored source files would affect the candidate build.');
  }
  for (let name of DESKTOP_PACKAGES) {
    let expected = git(['rev-parse', `HEAD:packages/${name}`]);
    let packageDir = path.join(root, 'packages', name);
    let actual = git(['rev-parse', 'HEAD'], packageDir);
    if (actual !== expected) throw new Error(`Package revision differs: ${name}`);
    if (['symbiote-ui', 'symbiote-engine'].includes(name) &&
      fs.existsSync(path.join(packageDir, 'node_modules'))) {
      throw new Error(`Local dependencies could shadow the pinned Symbiote source: ${name}`);
    }
  }
}

/** @returns {Promise<void>} */
async function main() {
  let args = options();
  let commit = args['--commit'];
  let version = args['--version'];
  let arch = args['--arch'];
  let min = Number(args['--schema-min']);
  let max = Number(args['--schema-max']);
  let nodeHash = await fileSha256(process.execPath);
  /** @type {NodeJS.ProcessEnv} */
  let env = {
    ...process.env,
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
    npm_config_offline: 'true',
    CARGO_NET_OFFLINE: 'true',
  };
  let rust = execFileSync(env.RUSTC || env.CARGO_BUILD_RUSTC || 'rustc', ['--version'], {
    cwd: path.join(desktop, 'src-tauri'),
    env,
    encoding: 'utf8',
  }).trim();
  if (!/^[a-f0-9]{40}$/.test(commit) || args['--reviewed-commit'] !== commit ||
    process.platform !== 'darwin' || !['arm64', 'x64'].includes(arch) || process.arch !== arch ||
    !validVersion(version) || args['--node-version'] !== process.versions.node ||
    args['--node-sha256'] !== nodeHash || args['--rust-version'] !== rust ||
    !Number.isSafeInteger(min) || min < 1 || min > max || max !== STATE_SCHEMA_VERSION) {
    throw new Error('Selected revision, review, platform, toolchain or schema does not match.');
  }
  cleanSource(commit);
  if (readJson(path.join(root, 'package.json')).version !== version) {
    throw new Error('Selected version differs from the Portal package.');
  }
  let notesFile = args['--notes'];
  let output = args['--output'];
  if (!path.isAbsolute(notesFile) || !path.isAbsolute(output) ||
    !fs.lstatSync(notesFile).isFile() || fs.statSync(notesFile).size > 65536 ||
    fs.realpathSync(path.dirname(output)) !== path.dirname(output) ||
    output === root || output.startsWith(root + path.sep)) {
    throw new Error('Use an absolute notes file and a new output directory outside the checkout.');
  }
  let notes = fs.readFileSync(notesFile, 'utf8');
  if (!notes.trim()) throw new Error('Release notes are required.');
  let packages = {};
  for (let name of DESKTOP_PACKAGES) {
    packages[name] = {
      version: readJson(path.join(root, 'packages', name, 'package.json')).version,
      commit: git(['rev-parse', `HEAD:packages/${name}`]),
      lockSha256: await fileSha256(path.join(root, 'packages', name, 'package-lock.json')),
    };
  }
  let identity = {
    format: 1,
    commit,
    version,
    stateSchema: STATE_SCHEMA_VERSION,
    schema: { min, max },
    platform: 'darwin',
    arch,
    node: { version: process.versions.node, sha256: nodeHash },
    build: {
      rust,
      cargoLockSha256: await fileSha256(path.join(desktop, 'src-tauri', 'Cargo.lock')),
      desktopLockSha256: await fileSha256(path.join(desktop, 'package-lock.json')),
    },
    lockSha256: await fileSha256(path.join(root, 'package-lock.json')),
    packages,
  };
  env.PORTAL_STAGE_IDENTITY = JSON.stringify(identity);
  /**
   * @param {string} command
   * @param {string[]} parameters
   * @param {string} [cwd]
   * @returns {void}
   */
  function run(command, parameters, cwd = root) {
    execFileSync(command, parameters, { cwd, env, stdio: 'inherit' });
  }
  // Use a dedicated checkout with populated npm and Cargo caches.
  for (let cwd of [
    root,
    path.join(root, 'packages', 'agent-pool-mcp'),
    path.join(root, 'packages', 'project-graph-mcp'),
    desktop,
  ]) {
    run('npm', ['ci', '--offline'], cwd);
  }
  run(process.execPath, ['scripts/build-web.js']);
  run(process.execPath, ['desktop/scripts/stage-portal.mjs']);
  let staged = path.join(desktop, 'src-tauri', 'runtime');
  let runtimeFiles = new Map();
  await checkTree(staged, async file => {
    runtimeFiles.set(path.relative(staged, file), await fileSha256(file));
  });
  let target = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  let config = JSON.stringify({ version, bundle: { resources: { 'runtime/': 'runtime/' } } });
  // An isolated Cargo target prevents a previous ignored bundle from becoming the payload.
  let cargoTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-candidate-'));
  try {
    env.CARGO_TARGET_DIR = cargoTarget;
    let paths = builderPaths(root, cargoTarget);
    env.CARGO_ENCODED_RUSTFLAGS = encodedRustFlags(paths);
    delete env.RUSTFLAGS;
    env.PORTAL_EXPECTED_RUSTFLAGS = env.CARGO_ENCODED_RUSTFLAGS;
    run(path.join(desktop, 'node_modules', '.bin', 'tauri'), [
      'build', '--config', config, '--target', target, '--bundles', 'app', '--', '--locked', '--offline',
    ], desktop);
    cleanSource(commit);
    let app = path.join(cargoTarget, target, 'release', 'bundle', 'macos', 'Agent Portal.app');
    // Seal the outer bundle only. Nested binaries must retain their staged hashes.
    run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', app]);
    run('/usr/bin/codesign', ['--verify', '--strict', '--deep', app]);
    let check = contentCheck(paths, app);
    let runtime = path.join(app, 'Contents', 'Resources', 'runtime');
    await checkTree(app, async file => {
      if (!file.startsWith(runtime + path.sep)) return check(file);
      let relative = path.relative(runtime, file);
      let hash = await fileSha256(file);
      if (runtimeFiles.get(relative) !== hash) throw new Error('Bundled runtime differs from staging.');
      // Upstream Node can contain paths from its own build host.
      if (relative === 'node/bin/node') {
        if (hash !== nodeHash) throw new Error('Bundled Node executable differs from selected binary.');
      } else await check(file);
      runtimeFiles.delete(relative);
    });
    if (runtimeFiles.size) throw new Error('Incomplete bundled runtime.');
    let release = readJson(path.join(runtime, 'agent-portal', 'release.json'));
    validateDesktopManifest(release);
    for (let [key, value] of Object.entries(identity)) {
      if (JSON.stringify(release[key]) !== JSON.stringify(value)) throw new Error('Built identity differs.');
    }
    fs.mkdirSync(output, { mode: 0o700 });
    try {
      let archive = path.join(output, 'candidate.zip');
      // Strip host extra fields and store links as links so archive validation rejects them.
      delete env.ZIPOPT;
      delete env.ZIP;
      run('/usr/bin/zip', ['-q', '-X', '-y', '-r', archive, path.basename(app)], path.dirname(app));
      validateDesktopArchive(archive);
      await verifyDesktopTree(archive, path.dirname(app));
      await check(archive);
      let manifest = {
        ...release,
        notes,
        payload: { bytes: fs.statSync(archive).size, sha256: await fileSha256(archive) },
      };
      validateCandidateManifest(manifest);
      let manifestFile = path.join(output, 'candidate.json');
      let bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
      if (bytes.length > MANIFEST_LIMIT) throw new Error('Desktop candidate manifest exceeds 32 MiB.');
      fs.writeFileSync(manifestFile, bytes, { flag: 'wx' });
      await check(manifestFile);
      console.log('Ad hoc sealed app prepared. Offline manifest signing and explicit staging are separate steps.');
    } catch (error) {
      fs.rmSync(output, { recursive: true, force: true });
      throw error;
    }
  } finally {
    fs.rmSync(cargoTarget, { recursive: true, force: true });
  }
}

await main();
