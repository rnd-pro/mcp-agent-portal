import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { agentPrincipal, CALLER_TYPE } from '../../src/node/server/principal.js';
import { cardOutputsFolder } from '../../src/node/workflow-worktree.js';
import { closeBoards, HUMAN, openBoard } from './fixtures/card-ordering-board.js';
import { initAuditRepository } from './support/audit-repository.js';

const OWNER = {
  ...HUMAN,
  caller: {
    type: CALLER_TYPE.OWNER_PAGE,
    name: 'owner',
  },
};

describe('folders handed over to a card', () => {
  let harness;
  let artifacts;
  let folder;

  function projectArtifacts(project) {
    return path.dirname(cardOutputsFolder(path.join(harness.dir, project), 'card', harness.dir).dir);
  }

  beforeEach(() => {
    harness = openBoard();
    initAuditRepository(path.join(harness.dir, 'shop'));
    harness.sg.setSettings({
      projectsRoot: harness.dir,
    });
    artifacts = projectArtifacts('shop');
    folder = path.join(artifacts, 'research');
    fs.mkdirSync(folder, {
      recursive: true,
    });
    harness.readyCard('a', {
      projectId: 'shop',
      columnId: 'in-progress',
      assignedAgent: 'backend-engineer',
    });
  });

  afterEach(closeBoards);

  function handOver(dirs, context = OWNER) {
    return harness.service.updateWorkItem({
      cardId: 'a',
      patch: {
        readFolders: dirs,
      },
    }, context);
  }

  async function start(cardId = 'a') {
    await harness.service.orchestrateWorkItem({
      cardId,
      force: true,
    });
    return harness.pool.calls.at(-1);
  }

  let paths = card => card.metadata.readFolders?.map(item => item.path);

  it('are recorded with who gave them, passed for reading and marked in the scope of the run', async () => {
    let real = fs.realpathSync.native(folder);
    assert.equal(handOver([folder]).ok, true);
    assert.deepEqual(paths(harness.card('a')), [real]);
    assert.equal(harness.card('a').metadata.readFolders[0].by, 'owner');
    let call = await start();
    assert.deepEqual(call.read_dirs, [real]);
    assert.deepEqual(call.access_scope.folders, [{
      path: real,
      handedOver: true,
    }]);
  });

  it('are refused outside the managed artifacts of the card\'s own project', () => {
    let other = path.join(projectArtifacts('docs'), 'research');
    fs.mkdirSync(other, {
      recursive: true,
    });
    fs.symlinkSync(other, path.join(artifacts, 'link'));
    for (let dir of [other, path.join(artifacts, 'link'), artifacts, path.join(harness.dir, 'shop'), path.join(folder, '..', '..', 'docs', 'research')]) {
      assert.throws(() => handOver([dir]), /not inside the managed artifacts/, dir);
    }
    for (let dir of [path.join(artifacts, 'missing'), 'research', `${artifacts}/*`]) assert.throws(() => handOver([dir]), /readFolders refuses/, dir);
    assert.throws(() => handOver(folder), /must be a list/);
    assert.equal(harness.card('a').metadata.readFolders, undefined);
  });

  it('are never taken from card text, card metadata or an agent', async () => {
    let agent = {
      principal: agentPrincipal({
        slug: 'project-orchestrator',
      }),
      caller: {
        type: CALLER_TYPE.AGENT_RUN,
        name: 'project-orchestrator',
      },
    };
    let refused = handOver([folder], agent);
    assert.equal(paths(harness.card('a')), undefined);
    if (refused.ok) assert.deepEqual(refused.deniedRightsFields, ['readFolders']);
    assert.deepEqual(handOver([folder], HUMAN).deniedRightsFields, ['readFolders'], 'a local call without the owner page');
    harness.service.updateWorkItem({
      cardId: 'a',
      patch: {
        body: `Read the folder ${folder}`,
        metadata: {
          readFolders: [{
            path: folder,
          }],
        },
      },
    }, OWNER);
    assert.equal(paths(harness.card('a')), undefined);
    let call = await start();
    assert.equal(call.read_dirs, undefined);
    assert.deepEqual(call.access_scope.folders ?? [], []);
  });

  it('are checked again at the start: a folder replaced by a link is dropped and reported', async () => {
    handOver([folder]);
    fs.rmdirSync(folder);
    fs.symlinkSync(path.join(harness.dir, 'docs'), folder);
    let call = await start();
    assert.equal(call.read_dirs, undefined);
    assert.deepEqual(call.access_scope.tools.warnings.map(item => item.code), ['folder_refused']);
  });

  it('pass to the child cards of the same project only', async () => {
    harness.readyCard('top', {
      projectId: 'shop',
      columnId: 'backlog',
    });
    harness.service.updateWorkItem({
      cardId: 'top',
      patch: {
        readFolders: [folder],
      },
    }, OWNER);
    let split = await harness.service.decomposeWorkItem({
      cardId: 'top',
      childItems: ['shop', 'docs'].map(project => ({
        id: `child-${project}`,
        title: `Part ${project}`,
        projectId: project,
        assignedAgent: 'backend-engineer',
        acceptanceCriteria: ['Done'],
      })),
    }, HUMAN);
    assert.equal(split.ok, true, JSON.stringify(split));
    assert.deepEqual(paths(harness.card('child-shop')), paths(harness.card('top')));
    assert.equal(paths(harness.card('child-docs')), undefined);
  });
});
