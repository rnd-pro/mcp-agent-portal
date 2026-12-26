// The interface theme routes run code on the Portal page after a person's approval. Asked here with real task secrets,
// the real tool token and page headers: only the owner's page reaches a handler.
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { CALLER_ACTIONS } from '../../src/node/server/caller-actions.js';
import { withCallerAudit } from '../../src/node/server/caller-audit.js';
import { TASK_SECRET_HEADER, setVerifiedRunLookup } from '../../src/node/server/agent-identity-resolver.js';
import { approveTheme, beginAttempt, readApprovals, readSelection } from '../../src/node/server/interface-theme-state.js';
import { inspectPackage } from '../../src/node/server/interface-themes.js';
import { localToolToken, TOOL_TOKEN_HEADER } from '../../src/node/server/local-tool-token.js';
import { createInterfaceThemeRoutes } from '../../src/node/server/routes/interface-theme-routes.js';
import { getTaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

const THEME = 'sample-layout';
const FIXTURE = path.resolve('test/fixtures/interface-themes', THEME);
const PAGE_HEADERS = { origin: 'http://127.0.0.1:3100', 'sec-fetch-site': 'same-origin' };
const API = '/api/interface-themes';

// Each route with the state it acts on and the proof that it did.
const STEPS = {
  approve: {
    target: 'approve',
    body: ({ digest }) => ({ id: THEME, packageDigest: digest }),
    done: gallery => Boolean(readApprovals(gallery)[THEME]),
  },
  revoke: {
    target: 'revoke',
    prepare: ({ gallery, digest }) => approveTheme(gallery, THEME, digest),
    body: () => ({ id: THEME }),
    done: gallery => !readApprovals(gallery)[THEME],
  },
  attempts: {
    target: 'start',
    prepare: ({ gallery, digest }) => approveTheme(gallery, THEME, digest),
    body: ({ digest }) => ({ id: THEME, packageDigest: digest }),
    done: gallery => readSelection(gallery).attempt !== null,
  },
  'attempts/confirm': {
    target: 'confirm',
    prepare: openAttempt,
    body: ({ attemptId }) => ({ attemptId }),
    done: gallery => readSelection(gallery).attempt === null && readSelection(gallery).selected !== null,
  },
  'attempts/abandon': {
    target: 'abandon',
    prepare: openAttempt,
    body: ({ attemptId }) => ({ attemptId }),
    done: gallery => readSelection(gallery).notice?.reason === 'theme-start-failed',
  },
  standard: {
    target: 'standard',
    prepare: openAttempt,
    body: () => ({}),
    done: gallery => readSelection(gallery).selected === null,
  },
};

function mintSecret(taskId) {
  return getTaskSecretStore().mint({ taskId, serverAssignedSlug: 'orchestrator' }).secret;
}

// Page headers do not help a caller that names itself, nor one whose secret or token the server does not know.
const REFUSED = {
  'an agent run': () => ({ [TASK_SECRET_HEADER]: mintSecret('task-worker') }),
  'an agent run with page headers': () => ({ ...PAGE_HEADERS, [TASK_SECRET_HEADER]: mintSecret('task-worker') }),
  'the own turn of MAIN with page headers': () => ({ ...PAGE_HEADERS, [TASK_SECRET_HEADER]: mintSecret('task-main') }),
  'an unknown task secret with page headers': () => ({ ...PAGE_HEADERS, [TASK_SECRET_HEADER]: 'unknown-secret' }),
  'a local tool': () => ({ [TOOL_TOKEN_HEADER]: localToolToken() }),
  'a local tool with page headers': () => ({ ...PAGE_HEADERS, [TOOL_TOKEN_HEADER]: localToolToken() }),
  'an unknown tool token with page headers': () => ({ ...PAGE_HEADERS, [TOOL_TOKEN_HEADER]: 'unknown-token' }),
  'an unidentified local program': () => ({}),
  'a page of another site': () => ({ origin: 'https://example.com', 'sec-fetch-site': 'cross-site' }),
};

let scratch;
let board;
let gallery;
let routes;
let context;

function openAttempt(setup) {
  approveTheme(setup.gallery, THEME, setup.digest);
  setup.attemptId = beginAttempt(setup.gallery, THEME, setup.digest).attemptId;
}

before(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-interface-themes-'));
});

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  board = createBoardHarness();
  setVerifiedRunLookup(taskId => ({ runId: `run-${taskId}`, cardId: 'card', main: taskId === 'task-main' }));
  gallery = fs.mkdtempSync(path.join(scratch, 'gallery-'));
  fs.cpSync(FIXTURE, path.join(gallery, 'interfaces', THEME), { recursive: true });
  routes = withCallerAudit(createInterfaceThemeRoutes({ galleryDir: gallery }), CALLER_ACTIONS, () => board.sg);
  context = { gallery, digest: inspectPackage(gallery, THEME).packageDigest };
});

afterEach(async () => {
  await board.close();
  board.remove();
  setVerifiedRunLookup(() => null);
});

async function post(step, headers, remoteAddress = '127.0.0.1') {
  let req = Object.assign(Readable.from([Buffer.from(JSON.stringify(STEPS[step].body(context)))]), {
    method: 'POST',
    url: `${API}/${step}`,
    headers: { 'content-type': 'application/json', ...headers },
    socket: { remoteAddress },
  });
  let res = {
    statusCode: 200,
    setHeader() {},
    writeHead(status) {
      this.statusCode = status;
    },
    end() {},
  };
  await routes[`POST ${API}/${step}`](req, res);
  return res.statusCode;
}

function rows() {
  return Object.values(board.sg.get('workflowTransitions') ?? {})
    .filter(event => event.eventType === 'caller.action')
    .map(event => event.records?.[0] ?? event.sideEffects?.[0])
    .map(row => [row.action, row.target, row.result]);
}

it('covers every mutating interface theme route', () => {
  let mutating = Object.keys(routes).filter(route => !route.startsWith('GET ')).sort();
  assert.deepEqual(mutating, Object.keys(STEPS).map(step => `POST ${API}/${step}`).sort());
});

for (let [step, { target, prepare, done }] of Object.entries(STEPS)) {
  describe(`POST ${API}/${step}`, () => {
    beforeEach(() => prepare?.(context));

    it('is open to the owner page and recorded', async () => {
      assert.equal(done(gallery), false);
      assert.equal(await post(step, PAGE_HEADERS), 200);
      assert.equal(done(gallery), true);
      assert.deepEqual(rows(), [['interface.theme', `interface-theme.${target}`, 'accepted']]);
    });

    for (let [caller, headers] of Object.entries(REFUSED)) {
      it(`refuses ${caller}, changes nothing and records it`, async () => {
        assert.equal(await post(step, headers()), 403);
        assert.equal(done(gallery), false);
        assert.deepEqual(rows(), [['interface.theme', `interface-theme.${target}`, 'refused']]);
      });
    }

    it('refuses a page on another machine', async () => {
      assert.equal(await post(step, PAGE_HEADERS, '192.168.1.20'), 403);
      assert.equal(done(gallery), false);
    });
  });
}
