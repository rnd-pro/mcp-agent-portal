import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { snapshotPreview } from '../../src/node/preview-publication/preview-content.js';
import { createSiteRepository } from '../../src/node/preview-publication/site-repository.js';
import { agentPrincipal, humanPrincipal } from '../../src/node/server/principal.js';
import { createPreviewSource } from '../../src/node/shared-copy/preview-source.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { git, read, temporaryRepo, writeFiles } from '../setup/shared-copy-repo.js';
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

// The card gets work again after its commit.
function reopen(id, files) {
  stateGraph.merge(`workflowCards/${id}`, { columnId: 'in-progress', lifecycle: 'idle', assignedAgent: 'backend-engineer', files }, 'test');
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

  it('publishes the committed files whatever the checkout holds now', async () => {
    let first = { ...FIRST, 'preview/page.html': '<p>one</p>\n' };
    await work('one', Object.keys(first), first);
    await audit('one');
    await commit('one', Object.keys(first));
    let isPublished = async () => {
      let answer = await publish();
      assert.equal(answer.ok, true, answer.reason);
      assert.deepEqual(['one.webp', 'page.html'].map(shown), [first['preview/one.webp'], first['preview/page.html']]);
      assert.throws(() => shown('three.webp'));
    };
    writeFiles(copy(), { 'preview/nobody.webp': 'image\0', '.gitattributes': '*.html text eol=crlf\n' });
    fs.appendFileSync(path.join(place.repo, '.git/info/exclude'), '*.log\n');
    writeFiles(copy(), { 'preview/build.log': 'log\n' });
    await isPublished();
    await work('two', ['preview/three.webp'], { 'preview/three.webp': 'image three\0' });
    await isPublished();
    git(['add', '--', 'preview/three.webp'], copy());
    git(['commit', '-q', '-m', 'feat: add the image of another card'], copy());
    await isPublished();
    fs.rmSync(path.join(copy(), 'preview'), { recursive: true });
    await isPublished();
    assert.equal((await publish('one', { ...ALBUM, path: 'other' })).error, 'invalid_path');
    assert.equal((await publish('one', { ...ALBUM, path: '../repo/src' })).error, 'outside_preview');
  });

  it('says that the working copy is missing', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    fs.renameSync(copy(), `${copy()}-away`);
    let answer = await publish();
    assert.equal(answer.error, 'worktree_missing', answer.reason);
    assert.match(answer.reason, /is missing at .*Restore the folder/);
  });

  it('keeps the link and the unchanged files of its earlier commit in the next revision', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    await commit('one', Object.keys(FIRST));
    let first = await publish();
    assert.equal(first.ok, true, first.reason);
    reopen('one', ['preview/two.webp']);
    await work('one', ['preview/two.webp'], { 'preview/two.webp': 'image two, again\0' });
    await audit('one');
    let second = await publish();
    assert.equal(second.ok, true, second.reason);
    assert.equal(second.preview.link, first.preview.link);
    assert.deepEqual([shown('one.webp'), shown('two.webp')], ['image one\0', 'image two, again\0']);
  });

  it('keeps the files, the commit review and the claims of a card apart from a merge of the base', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    let landed = await commit('one', Object.keys(FIRST));
    let first = await publish();
    assert.equal(first.ok, true, first.reason);
    // The base gets the published files with a commit of its own, and work of others.
    writeFiles(place.repo, { ...FIRST, 'src/c.js': 'newer\n', 'other/page.html': '<p>base</p>\n' });
    git(['add', '--', ...Object.keys(FIRST), 'src/c.js', 'other/page.html'], place.repo);
    git(['commit', '-qm', 'feat: publish a page'], place.repo);

    reopen('one', ['preview/two.webp']);
    await start('one', { files: ['preview/two.webp'], force: true });
    assert.equal(git(['rev-parse', 'HEAD^1'], copy()), landed.sha);
    assert.equal(read(copy(), 'src/c.js'), 'newer\n');
    writeFiles(copy(), { 'preview/two.webp': 'image two, again\0' });
    await finish('one');
    assert.deepEqual(Object.values(stateGraph.get('workflowSharedCopies'))[0].claims.map(claim => claim.path), ['preview/two.webp']);
    await audit('one');
    let second = await publish();
    assert.equal(second.ok, true, second.reason);
    assert.deepEqual([shown('one.webp'), shown('two.webp')], ['image one\0', 'image two, again\0']);
    let foreign = await publish('one', { ...ALBUM, path: 'other' });
    assert.equal(foreign.error, 'foreign_file', 'a file of the base is no file of the card');
    let again = await commit('one', ['preview/two.webp']);
    assert.deepEqual(again.paths, ['preview/two.webp']);
    assert.equal(git(['show', '--format=', '--name-only', again.sha], copy()), 'preview/two.webp');
    assert.equal((await publish()).ok, true);
  });

  it('refuses to publish without a file of the card that another card deleted, before and after the commit', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    await commit('one', Object.keys(FIRST));
    await start('two', { files: ['preview/one.webp'], force: true });
    fs.rmSync(path.join(copy(), 'preview/one.webp'));
    await finish('two');
    await audit('two');
    await commit('two', ['preview/one.webp']);
    reopen('one', ['preview/two.webp']);
    await work('one', ['preview/two.webp'], { 'preview/two.webp': 'image two, again\0' });
    await audit('one');
    let isRefused = async () => {
      let answer = await publish();
      assert.equal(answer.error, 'foreign_file', JSON.stringify(answer));
      assert.match(answer.reason, /preview\/one\.webp is gone/);
    };
    await isRefused();
    await commit('one', ['preview/two.webp']);
    await isRefused();
  });

  it('publishes without a file the card deleted itself, also in a later revision', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    await commit('one', Object.keys(FIRST));
    reopen('one', ['preview/one.webp']);
    await start('one', { files: ['preview/one.webp'], force: true });
    fs.rmSync(path.join(copy(), 'preview/one.webp'));
    await finish('one');
    await audit('one');
    let isPublished = async text => {
      let answer = await publish();
      assert.equal(answer.ok, true, answer.reason);
      assert.throws(() => shown('one.webp'));
      assert.equal(shown('two.webp'), text);
    };
    await isPublished('image two\0');
    await commit('one', ['preview/one.webp']);
    await isPublished('image two\0');
    reopen('one', ['preview/two.webp']);
    await work('one', ['preview/two.webp'], { 'preview/two.webp': 'image two, again\0' });
    await audit('one');
    await isPublished('image two, again\0');
  });

  it('does not ask who holds a committed file now', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    await commit('one', Object.keys(FIRST));
    reopen('one', ['preview/two.webp']);
    await work('one', ['preview/two.webp'], { 'preview/two.webp': 'image two, again\0' });
    await audit('one');
    await commit('one', ['preview/two.webp']);
    await work('two', ['preview/one.webp'], { 'preview/one.webp': 'image of two\0' });
    let answer = await publish();
    assert.equal(answer.ok, true, answer.reason);
    assert.equal(shown('one.webp'), 'image one\0');
  });

  it('refuses a committed file named as the folder', async () => {
    await work('one', undefined, FIRST);
    await audit('one');
    await commit('one', Object.keys(FIRST));
    let answer = await publish('one', { ...ALBUM, path: 'preview/one.webp' });
    assert.equal(answer.error, 'outside_preview', answer.reason);
    assert.match(answer.reason, /a real folder in the commit/);
  });

  it('gives the technical check of a card its own files only', async () => {
    await work('one', undefined, FIRST);
    await start('two');
    writeFiles(copy(), { 'src/b.js': 'b2\n' });
    await audit('one');
    let { check } = service.getCard('one').metadata.technicalContext;
    assert.deepEqual(check.scope.files, ['src/a.js']);
  });

  it('gives an independent review the files of the card only, or the reason why there are none', async () => {
    await work('one', undefined, FIRST);
    await start('two');
    writeFiles(copy(), { 'src/b.js': 'b2\n' });
    let review = async () => {
      let asked = await service.ownerControls.apply({
        cardId: 'one', action: 'request_audit', commandId: `review-${calls.length}`, expectedVersion: service.getCard('one').version,
        params: {}, reason: 'Second opinion.',
      }, PERSON);
      assert.equal(asked.status, 'audit_requested', JSON.stringify(asked));
      return calls.at(-1).arguments.prompt;
    };
    assert.match(await review(), /Checks of the touched files \(src\/a\.js\)/);

    stateGraph.merge('workflowCards/one', { metadata: { ...service.getCard('one').metadata, independentAudit: null } }, 'test');
    git(['config', 'filter.broken.clean', 'false'], place.repo);
    git(['config', 'filter.broken.required', 'true'], place.repo);
    fs.appendFileSync(path.join(place.repo, '.git/info/attributes'), 'preview/one.webp filter=broken\n');
    assert.match(await review(), /not run, changed files of the card unreadable/);
  });
});

describe('files of a preview that change while they are copied', () => {
  let request = { slug: 'album', title: 'Album', path: 'preview' };
  let target;
  let dir;

  // The source as the copy of the files sees it: `late` changes a file after they were listed.
  function snapshot(input, late) {
    let source = createPreviewSource({ dir, commit: null, ownCommits: [], otherHolder: () => null, ...input });
    return snapshotPreview({
      worktreePath: dir, request, target, shared: {
        ...source,
        async open(...args) {
          let opened = await source.open(...args);
          late?.();
          return opened;
        },
        async revision(...args) {
          writeFiles(dir, { 'preview/one.webp': 'one\0', 'preview/old.webp': 'old\0' });
          return source.revision(...args);
        },
      },
    });
  }

  beforeEach(() => {
    dir = place.repo;
    target = path.join(place.root, 'target');
    fs.mkdirSync(target);
    writeFiles(dir, { 'preview/old.webp': 'old\0' });
    git(['add', '--', 'preview/old.webp'], dir);
    git(['commit', '-q', '-m', 'feat: add an image'], dir);
    writeFiles(dir, { 'preview/one.webp': 'one\0' });
  });

  it('counts the copied bytes in the revision, not those on disk later', async () => {
    let input = { held: ['preview/one.webp'], paths: ['preview/one.webp'], ownCommits: [{ sha: git(['rev-parse', 'HEAD'], dir) }] };
    let audited = await snapshot(input);
    let changed = await snapshot(input, () => writeFiles(dir, { 'preview/one.webp': 'changed\0' }));
    assert.equal(read(target, 'preview/one.webp'), 'changed\0');
    assert.notEqual(changed.revision, audited.revision);
  });

  it('refuses an unchanged file that was copied with other bytes', async () => {
    let input = { held: ['preview/one.webp'], paths: ['preview/one.webp'], ownCommits: [{ sha: git(['rev-parse', 'HEAD'], dir) }] };
    await assert.rejects(snapshot(input, () => writeFiles(dir, { 'preview/old.webp': 'new\0' })), error => {
      assert.equal(error.code, 'not_audited');
      assert.match(error.message, /was not shown this version of the file: preview\/old\.webp/);
      return true;
    });
  });
});
