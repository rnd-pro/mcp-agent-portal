import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CALLER_TYPE, callerRefusal, classifyCaller } from '../../src/node/server/principal.js';
import {
  callerFromTaskSecret,
  resolveRequestCaller,
  setVerifiedRunLookup,
} from '../../src/node/server/agent-identity-resolver.js';
import { recordCallerAction, runCallerAction } from '../../src/node/server/caller-audit.js';
import {
  CLI_TOOL_NAME,
  localToolCaller,
  localToolToken,
  readLocalToolToken,
  TOOL_TOKEN_HEADER,
  _resetLocalToolToken,
} from '../../src/node/server/local-tool-token.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SECRET = 'secret-value-123';
const store = {
  resolve: secret => (secret === SECRET ? { taskId: 'task-7', serverAssignedSlug: 'reviewer' } : null),
};
const ownPageReq = { headers: { origin: 'http://127.0.0.1:3100', 'sec-fetch-site': 'same-origin' } };

test('classifyCaller assigns owner, agent, local tool and unidentified types', () => {
  assert.equal(classifyCaller({ ownPage: true }).type, CALLER_TYPE.OWNER_PAGE);
  assert.equal(classifyCaller({ localTool: { name: 'portal-cli' } }).type, CALLER_TYPE.LOCAL_TOOL);
  assert.equal(classifyCaller({}).type, CALLER_TYPE.UNIDENTIFIED);
  let agent = classifyCaller({
    secretPresented: true,
    binding: { slug: 'reviewer', taskId: 'task-7' },
  });
  assert.deepEqual(agent, { type: 'agent_run', name: 'reviewer', taskId: 'task-7', runId: null, main: false });
});

test('an unresolved secret stays unidentified even with owner page headers', () => {
  let caller = classifyCaller({ secretPresented: true, binding: null, ownPage: true });
  assert.equal(caller.type, CALLER_TYPE.UNIDENTIFIED);
});

test('MAIN is recognised only through the verified binding predicate, not a role name', () => {
  let binding = { slug: 'orchestrator', taskId: 'task-9' };
  assert.equal(classifyCaller({ secretPresented: true, binding }).main, false);
  assert.equal(classifyCaller({ secretPresented: true, binding, isMainTask: () => true }).main, true);
});

test('resolveRequestCaller ignores body and identity headers and reads only the secret', () => {
  let forged = {
    headers: {
      'x-agent-slug': 'owner',
      'x-agent-portal-task-secret': 'not-a-real-secret',
      ...ownPageReq.headers,
    },
  };
  let caller = resolveRequestCaller(forged, { store, ownPage: () => true });
  assert.equal(caller.type, CALLER_TYPE.UNIDENTIFIED);
  let valid = resolveRequestCaller({ headers: { 'x-agent-portal-task-secret': SECRET } }, { store });
  assert.equal(valid.type, CALLER_TYPE.AGENT_RUN);
  assert.equal(valid.name, 'reviewer');
});

test('an absent secret with owner page provenance is the owner, and without it unidentified', () => {
  assert.equal(resolveRequestCaller(ownPageReq, { store, ownPage: () => true }).type, CALLER_TYPE.OWNER_PAGE);
  assert.equal(resolveRequestCaller({ headers: {} }, { store, ownPage: () => false }).type, CALLER_TYPE.UNIDENTIFIED);
});

test('agent runs are refused stop and limit writes, restart unless MAIN, and nothing else is limited', () => {
  let agent = { type: 'agent_run', name: 'reviewer', main: false };
  let main = { type: 'agent_run', name: 'orchestrator', main: true };
  let owner = { type: 'owner_page', name: 'owner', main: false };
  let unidentified = { type: 'unidentified', name: 'unidentified', main: false };
  assert.ok(callerRefusal(agent, 'process.stop'));
  assert.ok(callerRefusal(agent, 'process.restart'));
  assert.ok(callerRefusal(main, 'settings.limits'));
  assert.equal(callerRefusal(main, 'process.restart'), null);
  assert.ok(callerRefusal(main, 'process.stop'));
  assert.equal(callerRefusal(agent, 'settings.write'), null);
  assert.equal(callerRefusal(owner, 'process.stop'), null);
  assert.equal(callerRefusal(unidentified, 'settings.limits'), null);
});

async function guardAction(input) {
  let ran = false;
  await runCallerAction(input, () => {
    ran = true;
  });
  return !ran;
}

function fakeStateGraph() {
  let committed = [];
  return {
    committed,
    get: () => undefined,
    commit: (ops, source, opts) => committed.push({ ops, source, opts }),
  };
}

test('a refused agent stop is answered 403 and journaled without the secret or body', async () => {
  let stateGraph = fakeStateGraph();
  let written = {};
  let res = {
    statusCode: 200,
    setHeader() {},
    writeHead(status) { written.status = status; },
    end(body) { written.body = body; },
  };
  let req = { headers: { 'x-agent-portal-task-secret': SECRET }, body: 'stop-me-SECRET' };
  let refused = await guardAction({
    stateGraph,
    req,
    res,
    action: 'process.stop',
    target: 'portal',
    deps: { store },
  });
  assert.equal(refused, true);
  assert.equal(written.status ?? res.statusCode, 403);
  assert.equal(stateGraph.committed.length, 1);
  let serialized = JSON.stringify(stateGraph.committed[0]);
  assert.ok(serialized.includes('"result":"refused"'));
  assert.ok(serialized.includes('"name":"reviewer"'));
  assert.ok(!serialized.includes(SECRET));
  assert.ok(!serialized.includes('stop-me'));
  assert.equal(stateGraph.committed[0].opts.durable, true);
});

test('an owner stop is accepted and journaled as accepted', async () => {
  let stateGraph = fakeStateGraph();
  let res = { setHeader() {}, writeHead() {}, end() {} };
  let refused = await guardAction({
    stateGraph,
    req: ownPageReq,
    res,
    action: 'process.stop',
    target: 'portal',
    deps: { store, ownPage: () => true },
  });
  assert.equal(refused, false);
  let serialized = JSON.stringify(stateGraph.committed[0]);
  assert.ok(serialized.includes('"result":"accepted"'));
  assert.ok(serialized.includes('"type":"owner_page"'));
});

test('recordCallerAction stores the decision fields and the caller identifiers only', () => {
  let stateGraph = fakeStateGraph();
  recordCallerAction(stateGraph, {
    caller: { type: 'unidentified', name: 'unidentified', taskId: null, runId: null, main: false },
    action: 'settings.write',
    target: 'settings',
    result: 'accepted',
    reason: null,
  });
  let [entry] = stateGraph.committed;
  let event = entry.ops[0].value;
  assert.equal(event.eventType, 'caller.action');
  assert.equal(event.status, 'accepted');
  assert.equal(event.sideEffects[0].action, 'settings.write');
  assert.equal(event.sideEffects[0].caller.type, 'unidentified');
});

const RUN_SECRETS = {
  'main-secret': { taskId: 'task-main', serverAssignedSlug: 'orchestrator' },
  'project-secret': { taskId: 'task-project', serverAssignedSlug: 'orchestrator' },
  'ended-secret': { taskId: 'task-ended', serverAssignedSlug: 'orchestrator' },
};
const runStore = { resolve: secret => RUN_SECRETS[secret] ?? null };
const LIVE_RUNS = {
  'task-main': { runId: 'run-main', cardId: 'card-main', main: true },
  'task-project': { runId: 'run-project', cardId: 'card-project', main: false },
};

function withRunLookup(lookup, action) {
  setVerifiedRunLookup(lookup);
  try {
    return action();
  } finally {
    setVerifiedRunLookup(() => null);
  }
}

test('a live MAIN run is accepted for restart and refused stop and replace', () => {
  withRunLookup(taskId => LIVE_RUNS[taskId] ?? null, () => {
    let caller = callerFromTaskSecret('main-secret', { store: runStore });
    assert.equal(caller.type, CALLER_TYPE.AGENT_RUN);
    assert.equal(caller.main, true);
    assert.equal(caller.runId, 'run-main');
    assert.equal(callerRefusal(caller, 'process.restart'), null);
    assert.ok(callerRefusal(caller, 'process.stop'));
    assert.ok(callerRefusal(caller, 'process.replace'));
  });
});

test('an orchestrator slug on a project card is refused restart without MAIN', () => {
  withRunLookup(taskId => LIVE_RUNS[taskId] ?? null, () => {
    let caller = callerFromTaskSecret('project-secret', { store: runStore });
    assert.equal(caller.name, 'orchestrator');
    assert.equal(caller.main, false);
    assert.ok(callerRefusal(caller, 'process.restart'));
  });
});

test('an ended run and a failed run lookup count as no live MAIN run', () => {
  withRunLookup(() => null, () => {
    assert.equal(callerFromTaskSecret('ended-secret', { store: runStore }).main, false);
  });
  withRunLookup(() => {
    throw new Error('board unavailable');
  }, () => {
    let caller = callerFromTaskSecret('main-secret', { store: runStore });
    assert.equal(caller.type, CALLER_TYPE.AGENT_RUN);
    assert.equal(caller.main, false);
  });
});

test('replace is refused for every agent run and admitted to the owner page', () => {
  let agent = { type: 'agent_run', name: 'reviewer', main: false };
  assert.ok(callerRefusal(agent, 'process.replace'));
  assert.equal(callerRefusal({ type: 'owner_page', name: 'owner', main: false }, 'process.replace'), null);
});

test('a MAIN restart writes an accepted journal row', async () => {
  setVerifiedRunLookup(taskId => LIVE_RUNS[taskId] ?? null);
  try {
    let stateGraph = fakeStateGraph();
    let res = { setHeader() {}, writeHead() {}, end() {} };
    let refused = await guardAction({
      stateGraph,
      req: { headers: { 'x-agent-portal-task-secret': 'main-secret' } },
      res,
      action: 'process.restart',
      target: 'portal',
      deps: { store: runStore },
    });
    assert.equal(refused, false);
    let serialized = JSON.stringify(stateGraph.committed[0]);
    assert.ok(serialized.includes('"result":"accepted"'));
    assert.ok(serialized.includes('"runId":"run-main"'));
    assert.ok(!serialized.includes('main-secret'));
  } finally {
    setVerifiedRunLookup(() => null);
  }
});

test('the named local tool token identifies the CLI only when it matches, in constant time', () => {
  _resetLocalToolToken();
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-token-'));
  try {
    let token = localToolToken(dir);
    assert.equal(fs.statSync(path.join(dir, 'local-tool-token')).mode & 0o777, 0o600);
    assert.equal(readLocalToolToken(dir), token);
    assert.deepEqual(localToolCaller(token, dir), { name: CLI_TOOL_NAME });
    assert.equal(localToolCaller(`${token}x`, dir), null);
    assert.equal(localToolCaller('wrong', dir), null);
    assert.equal(localToolCaller('', dir), null);
    assert.equal(localToolCaller(undefined, dir), null);
    let req = { headers: { [TOOL_TOKEN_HEADER]: token } };
    let caller = resolveRequestCaller(req, { toolTokenDir: dir });
    assert.equal(caller.type, 'local_tool');
    assert.equal(caller.name, CLI_TOOL_NAME);
    let wrong = resolveRequestCaller({ headers: { [TOOL_TOKEN_HEADER]: 'wrong' } }, { toolTokenDir: dir });
    assert.equal(wrong.type, 'unidentified');
    let bothSecretFirst = resolveRequestCaller({
      headers: { 'x-agent-portal-task-secret': SECRET, [TOOL_TOKEN_HEADER]: token },
    }, { store, toolTokenDir: dir });
    assert.equal(bothSecretFirst.type, 'agent_run');
  } finally {
    _resetLocalToolToken();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a state write touches a limit path when it is inside it or an ancestor, never a sibling', async () => {
  let { touchesLimitPath } = await import('../../src/node/server/state-write-guard.js');
  assert.equal(touchesLimitPath('settings/agentPortal/maxRuns', 'settings/agentPortal'), true);
  assert.equal(touchesLimitPath('settings', 'settings/agentPortal'), true);
  assert.equal(touchesLimitPath('', 'settings/agentPortal'), true);
  assert.equal(touchesLimitPath('settings/agentPortalOther', 'settings/agentPortal'), false);
  assert.equal(touchesLimitPath('workflowCards/c1/approvalMode', 'workflowCards'), true);
  assert.equal(touchesLimitPath('workflowRunsArchive/x', 'workflowRuns'), false);
});

test('a presented but invalid tool token is unidentified, even with owner page headers', () => {
  let stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-tool-token-'));
  _resetLocalToolToken();
  try {
    let validToken = localToolToken(stateDir);
    let ownPage = () => true;
    for (let presented of ['wrong-token-value', '', validToken.slice(0, 8)]) {
      let caller = resolveRequestCaller({ headers: { 'x-agent-portal-tool-token': presented } }, {
        ownPage,
        toolTokenDir: stateDir,
      });
      assert.equal(caller.type, CALLER_TYPE.UNIDENTIFIED, `token ${JSON.stringify(presented.slice(0, 8))}`);
    }
    let valid = resolveRequestCaller({ headers: { 'x-agent-portal-tool-token': validToken } }, {
      ownPage,
      toolTokenDir: stateDir,
    });
    assert.equal(valid.type, CALLER_TYPE.LOCAL_TOOL);
    let noToken = resolveRequestCaller({ headers: {} }, { ownPage, toolTokenDir: stateDir });
    assert.equal(noToken.type, CALLER_TYPE.OWNER_PAGE);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
