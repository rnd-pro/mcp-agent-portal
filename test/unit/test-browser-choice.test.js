import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findChrome } from '../browser/support/chrome.js';

const INSIDE = {
  'darwin-arm64': 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  'linux-x64': 'chrome-linux64/chrome',
};

describe('test browser choice', () => {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-browser-choice-'));
  let env = {
    PUPPETEER_CACHE_DIR: root,
  };

  after(() => {
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  /**
   * @param {string} name
   */
  function executable(name) {
    let file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '', { mode: 0o755 });
    return file;
  }

  it('falls back to the installed browsers in their order, or to nothing', () => {
    let installed = executable('installed/first');
    let candidates = [
      path.join(root, 'installed/absent'),
      installed,
      executable('installed/second'),
    ];
    assert.equal(findChrome({ env, candidates }), installed);
    assert.equal(findChrome({ env, candidates: [] }), null);
  });

  for (let [target, prefix] of [['darwin-arm64', 'mac_arm'], ['linux-x64', 'linux']]) {
    it(`takes the newest complete test browser on ${target}`, () => {
      let file = (version) => `chrome/${prefix}-${version}/${INSIDE[target]}`;
      executable(file('99.0.1.0'));
      executable(file('158.0.8127.9'));
      let newest = executable(file('158.0.8127.91'));
      fs.mkdirSync(path.dirname(path.join(root, file('200.0.0.0'))), { recursive: true });
      let candidates = [
        executable('installed/first'),
      ];
      assert.equal(findChrome({ env, target, candidates }), newest);
    });
  }

  it('keeps an existing CHROME_PATH first', () => {
    let chosen = executable('chosen');
    assert.equal(findChrome({
      env: {
        ...env,
        CHROME_PATH: chosen,
      },
      target: 'linux-x64',
    }), chosen);
  });
});
