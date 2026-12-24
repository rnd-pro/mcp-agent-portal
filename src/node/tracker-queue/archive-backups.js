// The rows a move could take away, saved on this machine before it: every row of the tab it deletes from, because
// Sheets deletes by row number and rows may shift at that moment. Once the move is compared, only its own row is kept.
import fs from 'node:fs';
import path from 'node:path';

import { writeJsonAtomic } from '../ops/file-lock.js';

const KEPT_MS = 90 * 24 * 60 * 60_000;

/** The archive's files hold the texts of the sheet. */
export const PRIVATE_FILE = {
  mode: 0o600,
  dirMode: 0o700,
};

/** @typedef {{ name: string, row: number, stored: object[] }} SavedRow */

/**
 * @param {string} dir
 * @param {() => number} now
 */
export function createArchiveBackups(dir, now) {
  let read = file => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  let times = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .filter(file => /^\d+\.json$/.test(file)).map(file => Number.parseInt(file, 10)).sort((a, b) => b - a);

  return {
    dir,
    /**
     * @param {string[]} header
     * @param {SavedRow[]} rows
     * @returns {string} the file
     */
    save(header, rows) {
      let file = `${Math.max(now(), (times()[0] ?? 0) + 1)}.json`;
      writeJsonAtomic(path.join(dir, file), {
        header,
        rows,
      }, PRIVATE_FILE);
      return file;
    },
    /**
     * @param {string} file
     * @param {string} name
     */
    keepOnly(file, name) {
      let { header, rows } = read(file);
      writeJsonAtomic(path.join(dir, file), {
        header,
        rows: rows.filter(item => item.name === name),
      }, PRIVATE_FILE);
    },
    /** @param {string} file */
    drop(file) {
      fs.rmSync(path.join(dir, file), {
        force: true,
      });
    },
    /**
     * The last saved state of a row.
     * @param {string} name
     * @param {string} [file] only this backup
     * @returns {(SavedRow & { header: string[] })|null}
     */
    find(name, file) {
      for (let candidate of file ? [file] : times().map(time => `${time}.json`)) {
        let { header, rows } = read(candidate);
        let row = rows.find(item => item.name === name);
        if (row) return {
          ...row,
          header,
        };
      }
      return null;
    },
    prune() {
      for (let time of times()) if (time < now() - KEPT_MS) this.drop(`${time}.json`);
    },
  };
}
