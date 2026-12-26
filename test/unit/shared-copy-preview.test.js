import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createSiteRepository } from '../../src/node/preview-publication/site-repository.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { read, temporaryRepo, writeFiles } from '../setup/shared-copy-repo.js';
import { createSiteFixture } from './support/preview-site-fixture.js';

const PERSON = { principal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }) };
const ORCHESTRATOR = { principal: agentPrincipal({ slug: 'orchestrator' }) };
const PERMISSION = 'Design previews. Mode: allowed within stated scope. Publish design previews of Example to the existing demo host '
  + '(example/site main, unlisted link) without approval per preview.';
const ALBUM = { slug: 'card-album', title: 'Card album', path: 'preview', permission: PERMISSION };

let place;
let stateGraph;
let service;
let site;
let calls;
let clock;

function createCard(id, files) {
  return service.createOrUpdateCard({
    id, title: `Change ${id}`, body: 'Work item.', columnId: 'in-progress', projectId: 'demo', domain: 'backend', owner: 'orchestrator',
    assignedAgent: 'backend-engineer', acceptanceCriteria: ['Done'], files, actor: 'test',
  }).card;
}

async function start(id, args = {}) {
  let started = await service.orchestrateWorkItem({ cardId: id, ...args });
  assert.equal(started.ok, true, JSON.stringify(started));
}

async function finish(id, output = 'Done.\nWORKFLOW_RESULT: completed', drive = false) {
  let run = Object.values(stateGraph.get('workflowRuns')).filter(item => item.cardId === id).at(-1);
  let tasks = new Map(run.taskIds.map(taskId => [taskId, {
    id: taskId, status: 'completed', events: [{ text: output }],
  }]));
  await service.reconcileWorkflowRuntimeTasks({ boardId: run.boardId }, tasks, { drive });
}

// The audit as the board runs and records it.
async function audit(id) {
  stateGraph.merge(`workflowCards/${id}`, { columnId: 'quality-audit', lifecycle: 'idle', assignedAgent: 'code-reviewer' }, 'test');
  await start(id, { force: true });
  await finish(id, 'Read everything.\nCOMPLETION_PROOF: PASS', true);
  assert.equal(stateGraph.get(`workflowChecks/${id}`).checks.audit.status, 'passed');
}

async function work(id, files, edits) {
  await start(id, { files, force: true });
  writeFiles(copy(), edits);
  await finish(id);
}

function copy() {
  return Object.values(stateGraph.get('workflowSharedCopies'))[0].path;
}

async function commit(id, paths) {
  let reviewed = await service.reviewCardCommitForCard({
    cardId: id, commitReview: { paths, message: { subject: `feat: change ${id}`, body: '' } },
  }, PERSON);
  assert.equal(reviewed.committable, true, JSON.stringify(reviewed));
  let committed = await service.commitCardForCard({ cardId: id }, ORCHESTRATOR);
  assert.equal(committed.ok, true, JSON.stringify(committed));
  return committed.commit;
}

function publish(id = 'one', preview = ALBUM) {
  return service.commitCardForCard({ cardId: id, preview }, ORCHESTRATOR);
}

function shown(file) {
  return site.show(`apps/card-album/images/${file}`).toString();
}

beforeEach(() => {
  place = temporaryRepo();
  clock = Date.now();
  calls = [];
  let context = 'memory/workspace/example-project/context.md';
  writeFiles(place.root, { [context]: `# Example\n\n## Agent Permissions\n\nAgent Permissions · Owner 2026-01-02 · ${PERMISSION}\n` });
  process.env.AGENT_PORTAL_MEMORY_ROOT = path.join(place.root, 'memory');
  site = createSiteFixture(place.root);
  stateGraph = new StateGraph({
    snapshotPath: path.join(place.root, 'state.json'), walPath: path.join(place.root, 'state.wal'), chatsDir: path.join(place.root, 'chats'),
  });
  stateGraph.commit([{ op: 'set', path: 'projects/demo', value: { id: 'demo', name: 'example-project', path: place.repo, workingCopy: 'shared' } }], 'test');
  let ids = 0;
  service = createWorkflowBoardService({
    stateGraph,
    now: () => clock++,
    makeId: prefix => `${prefix}-${++ids}`,
    projectRoot: place.repo,
    worktreeRoot: path.join(place.root, 'copies'),
    proxyManager: {
      requestFromChild: async (server, method, payload) => {
        calls.push(payload);
        return { content: [{ type: 'text', text: `Started task ${String(calls.length).padStart(8, '0')}-0000-4000-8000-000000000000` }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    },
    defaultPrincipal: PERSON.principal,
    previewPublication: { settings: () => site.settings, site: createSiteRepository(), waitMs: 60_000 },
  });
  service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
  createCard('one', ['preview/one.webp', 'preview/two.webp', 'src/a.js']);
  createCard('two', ['src/b.js']);
});

afterEach(async () => {
  await stateGraph.flushChatWrites();
  stateGraph.flush();
  delete process.env.AGENT_PORTAL_MEMORY_ROOT;
  fs.rmSync(place.root, { recursive: true, force: true });
});

const FIRST = { 'preview/one.webp': 'image one\0', 'preview/two.webp': 'image two\0', 'src/a.js': 'a2\n' };

describe('preview of a card in the shared copy', () => {
  it('publishes the audited files beside the changes of another card, and removes them', async () => {
    await work('one', undefined, FIRST);
    await start('two');
    writeFiles(copy(), { 'src/b.js': 'b2\n' });
    await audit('one');
    writeFiles(copy(), { 'src/b.js': 'b3\n' });
    let answer = await publish();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(answer.preview.sourceRevision, stateGraph.get('workflowChecks/one').checks.audit.artifactRevision);
    assert.equal(shown('one.webp'), 'image one\0');
    assert.equal(read(copy(), 'src/b.js'), 'b3\n');

    let removed = await publish('one', { remove: true, permission: PERMISSION });
    assert.equal(removed.ok, true, removed.reason);
    assert.equal(removed.preview.state, 'removed');
  });

  it('refuses a change after the audit, in the preview and in the other files of the card', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    for (let file of Object.keys(FIRST)) {
      writeFiles(copy(), { [file]: 'other' });
      assert.equal((await publish()).error, 'audit_required', file);
      writeFiles(copy(), { [file]: FIRST[file] });
    }
    fs.rmSync(path.join(copy(), 'preview/two.webp'));
    assert.equal((await publish()).error, 'audit_required', 'a file is gone');
    writeFiles(copy(), FIRST);
    assert.equal((await publish()).ok, true);
  });

  it('refuses files of another card and of nobody in the folder', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    writeFiles(copy(), { 'preview/three.webp': 'image three\0' });
    let nobody = await publish();
    assert.equal(nobody.error, 'foreign_file');
    assert.match(nobody.reason, /preview\/three\.webp is no change of this card/);
    fs.rmSync(path.join(copy(), 'preview/three.webp'));
    await work('two', ['preview/three.webp'], { 'preview/three.webp': 'image three\0' });
    let other = await publish();
    assert.equal(other.error, 'foreign_file');
    assert.match(other.reason, /preview\/three\.webp belongs to card two/);
  });

  it('publishes the committed files after another card changed them', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    await commit('one', Object.keys(FIRST));
    await work('two', ['preview/one.webp'], { 'preview/one.webp': 'image of two\0' });
    let first = await publish();
    assert.equal(first.ok, true, first.reason);
    assert.equal(shown('one.webp'), 'image one\0');
  });

  it('keeps the link and the unchanged files of its earlier commit in the next revision', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    await commit('one', Object.keys(FIRST));
    let first = await publish();
    assert.equal(first.ok, true, first.reason);
    stateGraph.merge('workflowCards/one', { columnId: 'in-progress', lifecycle: 'idle', assignedAgent: 'backend-engineer', files: ['preview/two.webp'] }, 'test');
    await work('one', ['preview/two.webp'], { 'preview/two.webp': 'image two, again\0' });
    await audit('one');
    let second = await publish();
    assert.equal(second.ok, true, second.reason);
    assert.equal(second.preview.link, first.preview.link);
    assert.deepEqual([shown('one.webp'), shown('two.webp')], ['image one\0', 'image two, again\0']);
  });

  it('gives the technical check of a card its own files only', async () => {
    await work('one', undefined, FIRST);
    await start('two');
    writeFiles(copy(), { 'src/b.js': 'b2\n' });
    await audit('one');
    let { check } = service.getCard('one').metadata.technicalContext;
    assert.deepEqual(check.scope.files, ['src/a.js']);
  });
});
