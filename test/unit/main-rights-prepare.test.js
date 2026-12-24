import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { rightsRuntime } from '../../src/node/main-rights/rights-runtime.js';
import { OWNER_SUBJECTS } from '../../src/node/main-rights/prepare.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { REFUSED_CALLERS, contextOf, createRightsHarness } from './fixtures/main-rights.js';

const OWNER = Object.freeze({ principal: humanPrincipal({ label: 'local-human' }) });
const WISH = Object.freeze({
  action: 'prepare',
  subject: 'model_group',
  change: 'Use the synthetic group for audits.',
  reason: 'Audits wait for capacity.',
});

let harness;
let configDir;
let previousConfig;

function recording(on) {
  fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: on ? { improvementProposals: { recording: true } } : {} }));
}

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-rights-prepare-'));
  previousConfig = process.env.PORTAL_CONFIG_PATH;
  process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
  recording(true);
  harness = createRightsHarness();
  let proxy = { ...harness.pool.proxy, workflowBoardService: harness.service };
  harness.stubs.recordProposal = rightsRuntime(proxy, harness.sg).recordProposal;
  harness.sg.commit([
    { op: 'set', path: 'tasks/task-main', value: { status: 'running', chatId: harness.service.orchestration.ensureMain().chatId } },
    { op: 'set', path: 'workflowRuns/run-main', value: { id: 'run-main', cardId: 'card-main', status: 'running', taskIds: ['task-main'] } },
  ], 'test');
});

afterEach(async () => {
  await harness.close();
  if (previousConfig === undefined) delete process.env.PORTAL_CONFIG_PATH;
  else process.env.PORTAL_CONFIG_PATH = previousConfig;
  fs.rmSync(configDir, { recursive: true, force: true });
});

function items() {
  return harness.service.improvementProposals.list(OWNER).items;
}

function limitState() {
  let { sg } = harness;
  return JSON.stringify([
    sg.getSettings(),
    sg.get('workflowBoards'),
    Object.keys(sg.get('workflowCards')).filter(id => sg.get(`workflowCards/${id}`).kind !== 'discussion'),
    sg.get('mainRights') ?? null,
    fs.readFileSync(process.env.PORTAL_CONFIG_PATH, 'utf8'),
  ]);
}

describe('prepare', () => {
  it('stores every owner-only subject as an open proposal and applies nothing', async () => {
    assert.deepEqual(Object.keys(OWNER_SUBJECTS), [
      'own_rights', 'audit_gate', 'run_guard', 'permission_records', 'resource_policy', 'model_group', 'approvals',
    ]);
    let before = limitState();
    for (let subject of Object.keys(OWNER_SUBJECTS)) {
      let answer = await harness.call({ ...WISH, subject });
      assert.deepEqual([answer.ok, answer.applied, answer.state], [true, false, 'open'], answer.error);
    }
    assert.equal(items().length, 7);
    assert.ok(items().every(item => item.state === 'open' && item.history[0].by === 'MAIN'));
    assert.equal(limitState(), before);
    assert.equal(harness.pool.calls.length, 0);
    assert.equal(harness.rows().length, 7);
    assert.equal(JSON.stringify(harness.rows()).includes('synthetic group'), false);
  });

  it('starts no task and changes nothing when the owner approves it, and no agent can decide it', async () => {
    let { proposalId: id, revision } = await harness.call(WISH);
    let before = limitState();
    let agent = { principal: agentPrincipal({ slug: 'orchestrator' }) };
    let { results: [byAgent] } = await harness.service.improvementProposals.approve({ items: [{ id, revision }] }, agent);
    assert.equal(byAgent.error, 'not_allowed');
    let { results: [byOwner] } = await harness.service.improvementProposals.approve({ items: [{ id, revision }] }, OWNER);
    assert.equal(byOwner.error, 'project_required');
    assert.equal(limitState(), before);
    assert.equal(items()[0].state, 'open');
  });

  it('gives no preview or record that apply or undo accept', async () => {
    let { proposalId } = await harness.call(WISH);
    assert.equal((await harness.call({ action: 'apply', previewId: proposalId })).ok, false);
    assert.equal((await harness.undo(proposalId)).ok, false);
  });

  it('refuses unknown subjects, extra fields and bad texts', async () => {
    for (let bad of [
      { subject: '__proto__' },
      { subject: 'settings' },
      { change: '' },
      { change: { roots: [] } },
      { change: 'x'.repeat(2001) },
      { reason: null },
      { projectId: 'site' },
      { acceptanceCriteria: ['x'] },
      { evidence: [] },
    ]) assert.equal((await harness.call({ ...WISH, ...bad })).ok, false, JSON.stringify(bad).slice(0, 80));
    assert.equal(items().length, 0);
  });

  it('refuses every other caller, and MAIN while the owner keeps recording off', async () => {
    for (let [, caller] of REFUSED_CALLERS) assert.equal((await harness.call(WISH, contextOf(caller))).ok, false);
    recording(false);
    assert.equal((await harness.call(WISH)).ok, false);
    assert.equal(harness.rows().at(-1).reason, 'recording_off');
    assert.equal(items().length, 0);
  });
});
