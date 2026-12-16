import fs from 'node:fs';
import path from 'node:path';

import { writeJsonAtomic } from '../ops/file-lock.js';

const OWNER_PAUSE_FILE = 'owner-pause.json';

/** @typedef {{ since: number }} OwnerPause */

/**
 * The owner's saved pause of the tracker queue's new claims. A missing file means not paused; a file that cannot
 * be read or parsed fails loudly, because resuming intake on a guess would take tasks the owner held back.
 * @param {string} stateDir
 * @returns {OwnerPause | null}
 */
export function readOwnerPause(stateDir) {
  let file = path.join(stateDir, OWNER_PAUSE_FILE);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let pause;
  try {
    pause = JSON.parse(text);
  } catch (error) {
    throw new Error(`The owner pause of the tracker queue cannot be read from ${file} (${error.message}). Fix or remove the file; the queue does not start until then.`);
  }
  if (typeof pause?.since !== 'number') {
    throw new Error(`The owner pause of the tracker queue in ${file} has no valid "since" time. Fix or remove the file; the queue does not start until then.`);
  }
  return pause;
}

/**
 * Save the pause, or remove the file to resume.
 * @param {string} stateDir
 * @param {OwnerPause | null} pause
 * @returns {void}
 */
export function writeOwnerPause(stateDir, pause) {
  let file = path.join(stateDir, OWNER_PAUSE_FILE);
  if (pause) {
    writeJsonAtomic(file, pause);
    return;
  }
  fs.rmSync(file, {
    force: true,
  });
}
