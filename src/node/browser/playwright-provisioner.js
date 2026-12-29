import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  packageContractReady,
  pathIsWithin,
} from './managed-playwright-package-validation.js';

export const PLAYWRIGHT_VERSION = '1.66.1';
export const CHROMIUM_REVISION = '1260';

const PACKAGE_INTEGRITY = {
  playwright: 'sha512-dc9JMi1mUPTn0lNKkxLZQBFbFV3pU2xJjjCKx6mNi20ipII36WjWGsf+Yh/J7HrL5dxl4QtR3G892K/FLabMPw==',
  'playwright-core': 'sha512-lP5efAl+gYWinAxY57w9Nmrx84KG5xTxwNkMp+wygEFVXHLLjSIoVqRqW0DgJlLcTdr4qOKjyiyMb3tLHxJBAg==',
};
const MODULE_ROOT = path.dirname(fileURLToPath(import.meta.url));
const SETUP_INACTIVITY_MS = 120_000;
const SUPPORTED_LINUX = new Set([
  'debian',
  'ubuntu',
]);
const CHROMIUM_EXECUTABLE_PATHS = {
  linux: {
    x64: [
      'chrome-linux64',
      'chrome',
    ],
    arm64: [
      'chrome-linux-arm64',
      'chrome',
    ],
  },
  darwin: {
    x64: [
      'chrome-mac-x64',
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    ],
    arm64: [
      'chrome-mac-arm64',
      'Google Chrome for Testing.app',
      'Contents',
      'MacOS',
      'Google Chrome for Testing',
    ],
  },
  win32: {
    x64: [
      'chrome-win64',
      'chrome.exe',
    ],
  },
};

/**
 * @param {AbortSignal} [parentSignal]
 * @returns {{ signal: AbortSignal, touch: () => void, close: () => void }}
 */
export function createSetupWatchdog(parentSignal) {
  let controller = new AbortController();
  let timer;
  let onParentAbort = () => controller.abort(parentSignal.reason);
  let touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error(
      'Playwright setup stopped making progress. Check network access and retry provisioning.',
    )), SETUP_INACTIVITY_MS);
  };
  if (parentSignal?.aborted) onParentAbort();
  else parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  touch();
  return {
    signal: controller.signal,
    touch,
    close() {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

/**
 * @param {unknown} error
 * @param {string} installRoot
 * @returns {string}
 */
export function sanitizedFailure(error, installRoot) {
  return String(error?.message || error)
    .replace(/https?:\/\/[^\s]+/gi, '<download-url>')
    .replaceAll(installRoot, '<managed-playwright>')
    .replaceAll(MODULE_ROOT, '<portal-runtime>')
    .replaceAll(process.execPath, '<portal-node>')
    .replaceAll(os.homedir(), '<user-home>')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function macOSSupport(release) {
  return Number(release.split('.')[0]) >= 23
    ? null
    : 'Playwright requires macOS 14 or later.';
}

function linuxSupport() {
  let releaseFile = '/etc/os-release';
  let text = fs.existsSync(releaseFile) ? fs.readFileSync(releaseFile, 'utf8') : '';
  let id = text.match(/^ID=(.*)$/m)?.[1]?.replaceAll('"', '').toLowerCase();
  let version = text.match(/^VERSION_ID=(.*)$/m)?.[1]?.replaceAll('"', '');
  let supportedVersion = id === 'debian' ? [
    '12',
    '13',
  ].includes(version)
    : id === 'ubuntu' ? [
      '22.04',
      '24.04',
      '26.04',
    ].includes(version)
      : false;
  return SUPPORTED_LINUX.has(id) && supportedVersion
    ? null
    : 'Playwright supports Debian 12/13 or Ubuntu 22.04/24.04/26.04 on Linux.';
}

function windowsSupport(release, version) {
  let build = Number(release.split('.').at(-1));
  let isSupportedServer = /windows server/i.test(version) && build >= 17763;
  return build >= 22000 || isSupportedServer
    ? null
    : 'Playwright requires Windows 11 or Windows Server 2019 or later.';
}

/**
 * @param {string} [platform]
 * @param {string} [architecture]
 * @param {string} [release]
 * @param {string} [version]
 * @param {string} [nodeVersion]
 * @returns {{ supported: boolean, reason: string | null, platform: string, architecture: string, nodeVersion: string }}
 */
export function platformSupport(
  platform = process.platform,
  architecture = process.arch,
  release = os.release(),
  version = os.version(),
  nodeVersion = process.versions.node,
) {
  let checkPlatform = {
    darwin: () => macOSSupport(release),
    win32: () => windowsSupport(release, version),
    linux: linuxSupport,
  }[platform];
  let architectures = platform === 'win32' ? [
    'x64',
  ] : [
    'x64',
    'arm64',
  ];
  let nodeMajor = Number(nodeVersion.split('.')[0]);
  let reason = ![22, 24, 26].includes(nodeMajor)
    ? 'Playwright 1.66.1 requires Node.js 22, 24, or 26. Update the Agent Portal runtime and retry.'
    : !checkPlatform ? `Playwright is unavailable on ${platform}.`
    : !architectures.includes(architecture) ? `Playwright is unavailable for ${architecture} on ${platform}.`
      : checkPlatform();
  return {
    supported: !reason,
    reason,
    platform,
    architecture,
    nodeVersion,
  };
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      return reject(options.signal.reason || new Error('Playwright setup was cancelled.'));
    }
    let child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      stdio: [
        'ignore',
        'pipe',
        'pipe',
      ],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let aborted = false;
    let onAbort = () => {
      aborted = true;
      child.kill();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      options.onActivity?.();
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      options.onActivity?.();
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', code => {
      options.signal?.removeEventListener('abort', onAbort);
      if (aborted) return reject(options.signal.reason || new Error('Playwright setup was cancelled.'));
      if (code === 0) return resolve({
        stdout,
        stderr,
      });
      let detail = sanitizedFailure(new Error(`${stdout}\n${stderr}`), options.installRoot);
      reject(new Error(
        `Playwright provisioning command failed (${code ?? 'no exit code'}): ${detail.slice(0, 500) || 'no diagnostic output'}`,
      ));
    });
  });
}

async function downloadPackage(name, destination, signal, onActivity, installRoot) {
  let url = `https://registry.npmjs.org/${name}/-/${name}-${PLAYWRIGHT_VERSION}.tgz`;
  let response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Could not download the official ${name} package (HTTP ${response.status}).`);
  let chunks = [];
  let reader = response.body.getReader();
  while (true) {
    let { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    onActivity?.();
  }
  let archive = Buffer.concat(chunks);
  let integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  if (integrity !== PACKAGE_INTEGRITY[name]) throw new Error(`The official ${name} package failed its integrity check.`);
  extractPackage(archive, destination, installRoot);
}

function archiveEntry(bytes, offset) {
  let header = bytes.subarray(offset, offset + 512);
  let name = header.subarray(0, 100).toString().replace(/\0.*$/, '');
  let prefix = header.subarray(345, 500).toString().replace(/\0.*$/, '');
  let relative = path.posix.normalize(`${prefix ? `${prefix}/` : ''}${name}`);
  let size = Number.parseInt(header.subarray(124, 136).toString().replace(/\0.*$/, '').trim() || '0', 8);
  return {
    header,
    relative,
    size,
    content: bytes.subarray(offset + 512, offset + 512 + size),
    nextOffset: offset + 512 + Math.ceil(size / 512) * 512,
  };
}

function archiveTarget(relative, destination) {
  if (relative === 'package') return null;
  if (!relative.startsWith('package/') || relative.includes('../') || path.posix.isAbsolute(relative)) {
    throw new Error('The official Playwright package archive contains an unsafe path.');
  }
  let target = path.resolve(destination, relative.slice('package/'.length));
  if (target !== destination && !target.startsWith(`${destination}${path.sep}`)) {
    throw new Error('The official Playwright package archive escapes managed storage.');
  }
  return target;
}

function extractEntry(entry, destination) {
  let {
    header,
    relative,
    content,
  } = entry;
  let target = archiveTarget(relative, destination);
  if (!target) return;
  if (header[156] === 53) {
    fs.mkdirSync(target, {
      recursive: true,
      mode: 0o700,
    });
    return;
  }
  if (header[156] !== 0 && header[156] !== 48) {
    throw new Error('The official Playwright package archive contains an unsupported entry.');
  }
  fs.mkdirSync(path.dirname(target), {
    recursive: true,
    mode: 0o700,
  });
  fs.writeFileSync(target, content, {
    mode: Number.parseInt(header.subarray(100, 108).toString().trim(), 8) & 0o777,
  });
}

function extractPackage(archive, destination, installRoot) {
  let bytes;
  try {
    bytes = gunzipSync(archive);
  } catch (error) {
    throw new Error(`The official Playwright package archive is invalid: ${sanitizedFailure(error, installRoot)}`);
  }
  for (let offset = 0; offset + 512 <= bytes.length;) {
    let header = bytes.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    let entry = archiveEntry(bytes, offset);
    extractEntry(entry, destination);
    offset = entry.nextOffset;
  }
}

function browserExecutableAt(root, relativePath, platform, architecture) {
  let executableParts = CHROMIUM_EXECUTABLE_PATHS[platform]?.[architecture];
  if (!isExpectedExecutablePath(relativePath, executableParts)) return null;
  try {
    let trustedRoot = fs.realpathSync(root);
    let browserRoot = path.join(trustedRoot, 'browsers');
    let revisionRoot = path.join(browserRoot, `chromium-${CHROMIUM_REVISION}`);
    let executable = path.join(revisionRoot, ...executableParts);
    let realBrowserRoot = fs.realpathSync(browserRoot);
    let realRevisionRoot = fs.realpathSync(revisionRoot);
    let realExecutable = fs.realpathSync(path.resolve(root, relativePath));
    if (realBrowserRoot !== browserRoot || realRevisionRoot !== revisionRoot
      || realExecutable !== executable || !pathIsWithin(revisionRoot, realExecutable)) return null;
    if (!fs.statSync(realExecutable).isFile()) return null;
    if (platform !== 'win32') fs.accessSync(realExecutable, fs.constants.X_OK);
    return realExecutable;
  } catch {
    return null;
  }
}

function isExpectedExecutablePath(relativePath, executableParts) {
  if (typeof relativePath !== 'string' || !executableParts) return false;
  let expectedRelative = path.join(
    'browsers',
    `chromium-${CHROMIUM_REVISION}`,
    ...executableParts,
  );
  return !path.isAbsolute(relativePath) && path.normalize(relativePath) === expectedRelative;
}

/**
 * @param {string} root
 * @param {{ version?: string, browserRevision?: string, browserExecutable?: string }} manifest
 * @param {string} [platform]
 * @param {string} [architecture]
 * @param {string} [managedRoot]
 * @returns {{ packageReady: boolean, browserExecutable: string | null }}
 */
export function validatePlaywrightInstallation(
  root,
  manifest,
  platform = process.platform,
  architecture = process.arch,
  managedRoot,
) {
  let packageReady = packageContractReady(
    root,
    manifest,
    managedRoot,
    PLAYWRIGHT_VERSION,
    CHROMIUM_REVISION,
  );
  if (!packageReady) {
    return {
      packageReady: false,
      browserExecutable: null,
    };
  }
  return {
    packageReady,
    browserExecutable: browserExecutableAt(root, manifest.browserExecutable, platform, architecture),
  };
}

/**
 * @param {string} stage
 * @param {NodeJS.ProcessEnv} environment
 * @param {string} nodePath
 * @param {Function} [spawnProcess]
 * @param {Function} [downloadPackages]
 * @param {AbortSignal} [signal]
 * @param {() => void} [onActivity]
 * @param {string} [installRoot]
 * @returns {Promise<string>}
 */
export async function downloadAndInstall(
  stage,
  environment,
  nodePath,
  spawnProcess = run,
  downloadPackages = downloadPackage,
  signal,
  onActivity,
  installRoot,
) {
  let modulesDir = path.join(stage, 'node_modules');
  let playwrightDir = path.join(modulesDir, 'playwright');
  let coreDir = path.join(modulesDir, 'playwright-core');
  fs.mkdirSync(modulesDir, {
    recursive: true,
    mode: 0o700,
  });
  await downloadPackages('playwright', playwrightDir, signal, onActivity, installRoot);
  await downloadPackages('playwright-core', coreDir, signal, onActivity, installRoot);
  if (!validatePlaywrightInstallation(stage, {
    version: PLAYWRIGHT_VERSION,
    browserRevision: CHROMIUM_REVISION,
  }, process.platform, process.arch, installRoot).packageReady) {
    throw new Error('The pinned Playwright package did not install completely. Retry provisioning.');
  }
  await spawnProcess(nodePath, [
    path.join(playwrightDir, 'cli.js'),
    'install',
    'chromium',
  ], {
    env: environment,
    cwd: stage,
    signal,
    onActivity,
    installRoot,
  });
  let entryUrl = pathToFileURL(path.join(playwrightDir, 'index.mjs')).href;
  let probe = await spawnProcess(nodePath, [
    '--input-type=module',
    '-e',
    `let { chromium } = await import(process.argv[1]); process.stdout.write(chromium.executablePath());`,
    entryUrl,
  ], {
    env: environment,
    cwd: stage,
    signal,
    onActivity,
    installRoot,
  });
  let executablePath = probe.stdout.trim();
  let browserRoot = path.resolve(environment.PLAYWRIGHT_BROWSERS_PATH);
  if (!executablePath || !path.resolve(executablePath).startsWith(`${browserRoot}${path.sep}`)) {
    throw new Error('Playwright did not provision its pinned Chromium executable. Retry provisioning.');
  }
  let relativeExecutable = path.relative(stage, executablePath);
  let validation = validatePlaywrightInstallation(stage, {
    version: PLAYWRIGHT_VERSION,
    browserRevision: CHROMIUM_REVISION,
    browserExecutable: relativeExecutable,
  }, process.platform, process.arch, installRoot);
  if (!validation.packageReady) {
    throw new Error('The pinned Playwright package or Chromium executable is not usable. Retry provisioning.');
  }
  return relativeExecutable;
}
