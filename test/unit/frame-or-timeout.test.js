import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FRAME_FALLBACK_MS, frameOrTimeout } from '../../web/common/frame.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const realRequestFrame = globalThis.requestAnimationFrame;
const realCancelFrame = globalThis.cancelAnimationFrame;

let delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let readSource = (file) => fs.readFileSync(path.join(root, file), 'utf8');

/** A frame source the test drives by hand; `flush()` runs the frames requested so far. */
function manualFrames() {
  let callbacks = new Map();
  let nextId = 1;
  globalThis.requestAnimationFrame = (callback) => {
    let id = nextId++;
    callbacks.set(id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => callbacks.delete(id);
  return {
    get pending() {
      return callbacks.size;
    },
    flush() {
      let due = [...callbacks.values()];
      callbacks.clear();
      due.forEach((callback) => callback(performance.now()));
    },
  };
}

afterEach(() => {
  globalThis.requestAnimationFrame = realRequestFrame;
  globalThis.cancelAnimationFrame = realCancelFrame;
});

describe('frameOrTimeout', () => {
  it('runs on the next frame and not again when the fallback time passes', async () => {
    let frames = manualFrames();
    let runs = 0;
    frameOrTimeout(() => runs++, 20);
    assert.equal(runs, 0);
    frames.flush();
    assert.equal(runs, 1);
    await delay(40);
    assert.equal(runs, 1);
  });

  // The Explorer deep link in a hidden tab: no frame ever comes, the start-up work still runs.
  it('runs after the fallback time when no frame comes and drops the pending frame', async () => {
    let frames = manualFrames();
    let runs = 0;
    frameOrTimeout(() => runs++, 20);
    await delay(5);
    assert.equal(runs, 0);
    await delay(40);
    assert.equal(runs, 1);
    assert.equal(frames.pending, 0);
  });

  it('runs on a zero timer where the platform has no animation frames', async () => {
    globalThis.requestAnimationFrame = undefined;
    let runs = 0;
    frameOrTimeout(() => runs++, 1000);
    await delay(10);
    assert.equal(runs, 1);
  });

  it('runs nothing after cancel', async () => {
    let frames = manualFrames();
    let runs = 0;
    let cancel = frameOrTimeout(() => runs++, 20);
    cancel();
    frames.flush();
    await delay(40);
    assert.equal(runs, 0);
  });

  it('keeps the fallback short enough for a first paint', () => {
    assert.ok(FRAME_FALLBACK_MS > 0 && FRAME_FALLBACK_MS <= 250);
  });

  it('bounds the frame waits of the Explorer start-up, route file selection and first file load', () => {
    let app = readSource('web/app.js');
    let router = readSource('web/workspace-router.js');
    let route = router.slice(router.indexOf('function handleRoute()'), router.indexOf('/**', router.indexOf('function handleRoute()')));
    assert.match(route, /frameOrTimeout\(\(\) => \{\n\s+emit\('file-selected'/);
    assert.match(app, /handleRoute\(\);\n\n  frameOrTimeout\(async \(\) => \{/);
    assert.equal(app.includes('requestAnimationFrame'), false);
    assert.equal(router.includes('requestAnimationFrame'), false);

    let viewer = readSource('web/panels/CodeViewer/CodeViewer.js');
    assert.match(viewer, /frameOrTimeout\(\(\) => this\._loadFile\(state\.activeFile, projectId\)\)/);
    assert.equal(viewer.includes('requestAnimationFrame'), false);

    let tree = readSource('web/panels/FileTree/FileTree.js');
    assert.match(tree, /frameOrTimeout\(\(\) => this\._highlightFile\(state\.activeFile\)\)/);
    assert.match(tree, /frameOrTimeout\(\(\) => this\._highlightFile\(event\.detail\.path\)\)/);
  });
});
