import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * @param {{ installRoot: string, tryFileLock: (...args: any[]) => any }} options
 * @returns {{
 *   isInUse: () => boolean,
 *   reserve: () => () => void,
 *   track: (browser: { once: (event: string, callback: () => void) => unknown }, release: () => void) => void,
 * }}
 */
export function createManagedPlaywrightLeases({ installRoot, tryFileLock }) {
  let activeBrowsers = new Set();
  return {
    isInUse() {
      if (activeBrowsers.size) return true;
      if (!fs.existsSync(installRoot)) return false;
      return fs.readdirSync(installRoot).some(name => {
        if (!/^browser-[\w-]+\.lock$/.test(name)) return false;
        let release = tryFileLock(path.join(installRoot, name), {
          staleMs: Number.MAX_SAFE_INTEGER,
        });
        if (!release) return true;
        release();
        return false;
      });
    },
    reserve() {
      let leasePath = path.join(installRoot, `browser-${process.pid}-${randomUUID()}.lock`);
      let release = tryFileLock(leasePath, {
        staleMs: Number.MAX_SAFE_INTEGER,
      });
      if (!release) throw new Error('Managed browser use could not be reserved. Retry the launch.');
      return release;
    },
    track(browser, release) {
      activeBrowsers.add(browser);
      browser.once('disconnected', () => {
        activeBrowsers.delete(browser);
        release();
      });
    },
  };
}
