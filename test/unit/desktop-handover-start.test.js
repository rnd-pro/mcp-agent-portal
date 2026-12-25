import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cancelAbandonedHandover } from '../../src/node/runtime-continuity/desktop-handover.js';
import { handoverFile, writeDurable } from '../../src/node/runtime-continuity/desktop-recovery.js';

// The real start of a desktop handover, up to its drain. It runs only inside an app, so a small bundle holds copies of
// Node.js and the modules; the check of the signed candidate is the one part replaced.

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const COMMIT = 'a'.repeat(40);
const CANDIDATE = Object.freeze({
  digest: 'd'.repeat(64),
  commit: 'b'.repeat(40),
  version: '2.0.0',
});

/** The backend in the bundle: a start that `confirm` refuses, then one whose drain misses its deadline. */
function backendSource(stateDir) {
  return `import crypto from 'node:crypto';
import fs from 'node:fs';
import { handoverFile, readHandover, writeDurable } from './src/node/runtime-continuity/desktop-recovery.js';
import { planDesktopHandover, startDesktopHandover } from './src/node/runtime-continuity/desktop-handover.js';
import { readIdentity } from './src/node/runtime-continuity/desktop-process.js';
let stateDir = ${JSON.stringify(stateDir)};
let candidate = ${JSON.stringify(CANDIDATE)};
writeDurable(stateDir + '/runtime-continuity/generation.json', {
  generation: 4,
  commit: ${JSON.stringify(COMMIT)},
  stateSchema: 1,
  process: readIdentity(process.pid),
});
writeDurable(handoverFile(stateDir), { id: 'last', stateDir, phase: 'committed' });
let results = [];
for (let refused of [true, false]) {
  let events = [];
  let copies = () => fs.readdirSync('.').filter(name => name.startsWith('.incoming-')).length;
  let copiesInDrain = null;
  let seen = name => events.push([name, readHandover(stateDir).id === 'last' ? 'last' : readHandover(stateDir).phase]);
  await planDesktopHandover({ stateDir, digest: candidate.digest });
  let error = await startDesktopHandover({
    stateDir,
    ...candidate,
    commandId: crypto.randomUUID(),
    confirm() {
      seen('confirm');
      if (refused) throw new Error('The proof no longer holds.');
    },
    onBegun: () => seen('onBegun'),
  }, {
    drain: {
      active: null,
      async drain({ generation }) {
        seen('drain of ' + generation);
        copiesInDrain = copies();
        return { outcome: 'deadline', startedAt: Date.now() };
      },
      async release() {},
    },
    stateGraph: { flush() {} },
    projectRoot: stateDir,
    getPort: () => 49321,
    reportLast: () => seen('reportLast'),
  }).then(() => null, failure => failure.message);
  results.push({ error, events, copies: [copiesInDrain, copies()], left: readHandover(stateDir).id === 'last' ? 'last' : readHandover(stateDir).phase });
}
process.stdout.write('RESULT ' + JSON.stringify(results));
process.exit(0);
`;
}

describe('the start of a desktop handover', { skip: process.platform !== 'darwin' && 'needs macOS' }, () => {
  let dir;
  let refused;
  let begun;

  before(() => {
    dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'handover-start-'));
    let stateDir = path.join(dir, 'state');
    let bundle = path.join(dir, 'Portal.app');
    let runtime = path.join(bundle, 'Contents', 'Resources', 'runtime');
    let portal = path.join(runtime, 'agent-portal');
    let node = path.join(runtime, 'node', 'bin', 'node');
    let candidateApp = path.join(dir, 'candidate.app');
    for (let folder of [stateDir, candidateApp, path.dirname(node), path.join(portal, 'packages', 'agent-pool-mcp')]) {
      fs.mkdirSync(folder, { recursive: true });
    }
    let clone = (from, to) => execFileSync('cp', ['-Rc', from, to]);
    clone(process.execPath, node);
    for (let name of ['src', 'package.json', 'packages/agent-pool-mcp/src', 'packages/agent-pool-mcp/package.json']) {
      clone(path.join(ROOT, name), path.join(portal, name));
    }
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(portal, 'release.json'), JSON.stringify({ commit: COMMIT, stateSchema: 1 }));
    let candidateModule = path.join(portal, 'src/node/runtime-continuity/desktop-candidate.js');
    let source = fs.readFileSync(candidateModule, 'utf8');
    fs.writeFileSync(candidateModule, `${source.replace('export async function verifyDesktopCandidate', 'async function verifySigned')}
export let verifyDesktopCandidate = async () => (${JSON.stringify({ ...CANDIDATE, appPath: candidateApp })});
`);
    fs.writeFileSync(path.join(candidateApp, 'app'), '');
    fs.writeFileSync(path.join(portal, 'index.js'), backendSource(stateDir));
    let output = execFileSync(node, [path.join(portal, 'index.js')], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        PORTAL_STATE_DIR: stateDir,
        AGENT_POOL_LEDGER_DIR: path.join(stateDir, 'agent-pool-ledger'),
        PORTAL_DESKTOP_MANAGED: '1',
        PORTAL_DESKTOP_BUNDLE: bundle,
        PORTAL_DESKTOP_PID: String(process.pid),
      },
    });
    [refused, begun] = JSON.parse(output.split('RESULT ')[1]);
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('asks for the last confirmation before anything is recorded or drained', () => {
    assert.deepEqual(refused, {
      error: 'The proof no longer holds.',
      events: [['reportLast', 'last'], ['confirm', 'last']],
      copies: [null, 0],
      left: 'last',
    });
  });

  it('delivers the last result before its record is replaced, and tells that it has begun once it is recorded', () => {
    assert.deepEqual(begun.events, [
      ['reportLast', 'last'],
      ['confirm', 'last'],
      ['drain of 4', 'draining'],
      ['onBegun', 'draining'],
    ]);
    assert.match(begun.error, /did not drain/);
    assert.equal(begun.left, 'cancelled');
  });

  it('leaves no copy of the new app beside the installed one when it replaced nothing', () => {
    assert.deepEqual(begun.copies, [1, 0]);
  });

  it('removes the copy of an abandoned handover, never while the helper may use it', async () => {
    let stateDir = path.join(dir, 'state');
    let incomingBundle = path.join(dir, '.incoming-abandoned.app');
    let left = {};
    for (let phase of ['replacing', 'stop_desktop']) {
      fs.mkdirSync(incomingBundle, { recursive: true });
      let record = /** @type {any} */ ({ id: 'abandoned', stateDir, phase, incomingBundle });
      writeDurable(handoverFile(stateDir), record);
      await cancelAbandonedHandover({ record, release: async () => {}, retryMs: 5 });
      left[phase] = fs.existsSync(incomingBundle);
    }
    assert.deepEqual(left, { replacing: true, stop_desktop: false });
  });
});
