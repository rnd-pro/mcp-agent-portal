import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const chromiumExecutableParts = {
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

/** @typedef {{ env: NodeJS.ProcessEnv & { PLAYWRIGHT_BROWSERS_PATH: string } }} ProvisionerOptions */
/** @typedef {{ stdout: string, stderr: string }} ProvisionerResult */
/** @typedef {(command: string, args: string[], options: ProvisionerOptions) => Promise<ProvisionerResult>} Provisioner */

/**
 * @param {string} browsersRoot
 * @param {string} [platform]
 * @param {string} [architecture]
 * @returns {string}
 */
export function fakeChromiumExecutable(
  browsersRoot,
  platform = process.platform,
  architecture = process.arch,
) {
  let parts = chromiumExecutableParts[platform]?.[architecture];
  if (!parts) throw new Error(`No Chromium fixture layout for ${platform}/${architecture}.`);
  return path.join(browsersRoot, 'chromium-1260', ...parts);
}

/**
 * @param {{ marker?: string, failAt?: string }} [options]
 * @returns {Provisioner}
 */
export function fakeProvisioner({
  marker = 'healthy',
  failAt,
} = {}) {
  return async (command, args, options) => {
    if (args[0]?.endsWith('cli.js')) {
      if (failAt === 'browser') throw new Error('browser archive unavailable');
      fs.mkdirSync(path.dirname(fakeChromiumExecutable(options.env.PLAYWRIGHT_BROWSERS_PATH)), {
        recursive: true,
      });
      return {
        stdout: '',
        stderr: '',
      };
    }
    let executable = fakeChromiumExecutable(options.env.PLAYWRIGHT_BROWSERS_PATH);
    fs.mkdirSync(path.dirname(executable), { recursive: true });
    fs.writeFileSync(executable, marker, {
      mode: 0o700,
    });
    return {
      stdout: executable,
      stderr: '',
    };
  };
}

/**
 * @param {{ installRoot: string }} paths
 * @param {{ lockName?: string, staleMs?: number }} [options]
 * @returns {Promise<{ child: import('node:child_process').ChildProcess, stop: () => Promise<void> }>}
 */
export async function startLease(paths, {
  lockName,
  staleMs = Number.MAX_SAFE_INTEGER,
} = {}) {
  let lockPath = path.join(paths.installRoot, lockName || `browser-${process.pid}-controlled.lock`);
  let lockModule = new URL('../../../src/node/ops/file-lock.js', import.meta.url).href;
  let child = spawn(process.execPath, [
    '--input-type=module',
    '-e',
    "let { tryFileLock } = await import(process.argv[1]); let release = tryFileLock(process.argv[2], { staleMs: Number(process.argv[3]) }); if (!release) process.exit(2); process.stdout.write('ready'); setInterval(() => {}, 1000);",
    lockModule,
    lockPath,
    String(staleMs),
  ], {
    stdio: [
      'ignore',
      'pipe',
      'pipe',
    ],
  });
  await new Promise((resolve, reject) => {
    let timer = setTimeout(() => reject(new Error('Lease-holder process did not become ready.')), 5_000);
    child.stdout.once('data', () => {
      clearTimeout(timer);
      resolve();
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', code => {
      if (code !== 0) {
        clearTimeout(timer);
        reject(new Error(`Lease-holder process exited with code ${code}.`));
      }
    });
  });
  return {
    child,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    },
  };
}

/**
 * @param {string} name
 * @param {string} destination
 * @returns {Promise<void>}
 */
export async function fakeDownload(name, destination) {
  fs.mkdirSync(destination, {
    recursive: true,
  });
  let packageManifest = name === 'playwright'
    ? {
      name,
      version: '1.66.1',
      main: 'index.js',
      exports: {
        '.': {
          import: './index.mjs',
          require: './index.js',
          default: './index.js',
        },
      },
      dependencies: {
        'playwright-core': '1.66.1',
      },
    }
    : {
      name,
      version: '1.66.1',
      exports: {
        '.': {
          import: './index.mjs',
          require: './index.js',
          default: './index.js',
        },
      },
    };
  fs.writeFileSync(path.join(destination, 'package.json'), JSON.stringify(packageManifest));
  fs.writeFileSync(path.join(destination, 'cli.js'), '');
  fs.writeFileSync(path.join(destination, 'index.mjs'), [
    'export const chromium = {',
    '  launch: async options => ({',
    '    options,',
    '    once(event, callback) { if (event === "disconnected") callback(); },',
    '  }),',
    '};',
  ].join('\n'));
  fs.writeFileSync(path.join(destination, 'index.js'), 'module.exports = {};');
  if (name === 'playwright') {
    fs.mkdirSync(path.join(destination, 'lib'), {
      recursive: true,
    });
    fs.writeFileSync(path.join(destination, 'lib', 'program.js'), '');
  }
}
