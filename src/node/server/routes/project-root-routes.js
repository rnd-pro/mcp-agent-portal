import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { getStateGraph } from '../../state-graph.js';
import { localPageWriteRefusal } from '../network-auth.js';
import { json, parseBody } from './http.js';

const CHOOSE_FOLDER_SCRIPT = [
  'on run argv',
  'activate',
  'return POSIX path of (choose folder default location (POSIX file (item 1 of argv)))',
  'end run',
];
const USER_CANCELED_CODE = '(-128)';
const DIALOG_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * @param {string} dir
 * @returns {boolean}
 */
function isDirectory(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Validate the projects root setting: an absolute path to an existing directory, or empty to clear it.
 * @param {unknown} value
 * @returns {string|null} normalized absolute path, null when cleared
 */
export function validateProjectsRoot(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error('Projects root must be a path string');
  let trimmed = value.trim();
  if (!trimmed) return null;
  if (!path.isAbsolute(trimmed)) throw new Error('Projects root must be an absolute path');
  let resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved)) throw new Error(`Projects root does not exist: ${resolved}`);
  if (!isDirectory(resolved)) throw new Error(`Projects root is not a directory: ${resolved}`);
  return resolved;
}

/**
 * The folder the picker opens at: the requested folder, else the configured projects root, else home.
 * @param {unknown} requested
 * @param {string|null|undefined} projectsRoot
 * @returns {string}
 */
export function resolvePickerStart(requested, projectsRoot) {
  let candidates = [
    requested,
    projectsRoot,
  ];
  for (let candidate of candidates) {
    if (typeof candidate === 'string' && path.isAbsolute(candidate) && isDirectory(candidate)) {
      return path.resolve(candidate);
    }
  }
  return os.homedir();
}

/**
 * The macOS standard folder dialog, run by the portal backend on the owner's Mac so it serves the browser
 * and the desktop webview alike. The start folder is passed as an argument, never spliced into the script.
 * @param {string} startDir
 * @returns {Promise<string|null>} chosen folder, null when the owner cancels
 */
function chooseMacFolder(startDir) {
  let args = CHOOSE_FOLDER_SCRIPT.flatMap((line) => [
    '-e',
    line,
  ]);
  return new Promise((resolve, reject) => {
    execFile('osascript', [
      ...args,
      startDir,
    ], {
      timeout: DIALOG_TIMEOUT_MS,
    }, (error, stdout, stderr) => {
      if (error) {
        if (String(stderr).includes(USER_CANCELED_CODE)) resolve(null);
        else reject(new Error(String(stderr).trim() || error.message));
        return;
      }
      resolve(String(stdout).trim() || null);
    });
  });
}

export const macFolderDialog = {
  supported: process.platform === 'darwin',
  choose: chooseMacFolder,
};

/**
 * Projects root folder picker. The root itself is a global setting saved through POST /api/settings.
 * @param {{ stateGraph?: any, folderDialog?: { supported: boolean, choose: (startDir: string) => Promise<string|null> } }} [ctx]
 * @returns {Record<string, (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>>}
 */
export function createProjectRootRoutes(ctx = {}) {
  let getGraph = () => ctx.stateGraph || getStateGraph();
  let folderDialog = ctx.folderDialog || macFolderDialog;
  let dialogOpen = false;

  return {
    'POST /api/projects/choose-folder': async (req, res) => {
      let refusal = localPageWriteRefusal(req);
      if (refusal) {
        json(res, {
          error: refusal,
        }, 403);
        return;
      }
      if (!folderDialog.supported) {
        json(res, {
          error: 'unsupported',
        }, 501);
        return;
      }
      if (dialogOpen) {
        json(res, {
          error: 'A folder dialog is already open',
        }, 409);
        return;
      }
      let body = {};
      try {
        body = await parseBody(req);
      } catch {
        body = {};
      }
      let startDir = resolvePickerStart(body?.startDir, getGraph().getSettings().projectsRoot);
      dialogOpen = true;
      try {
        let chosen = await folderDialog.choose(startDir);
        json(res, {
          ok: true,
          path: chosen ? path.resolve(chosen) : null,
          startDir,
        });
      } catch (error) {
        json(res, {
          error: error.message,
        }, 500);
      } finally {
        dialogOpen = false;
      }
    },
  };
}
