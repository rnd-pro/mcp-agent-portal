import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { agentPrincipal, CALLER_TYPE } from '../../src/node/server/principal.js';
import {
  checkedFolders, currentHandedFolders, folderCheckText, pinHandedFolders, settleHandedFolders,
} from '../../src/node/workflow-read-folders.js';
import { cardOutputsFolder } from '../../src/node/workflow-worktree.js';
import { closeBoards, HUMAN, openBoard } from './fixtures/card-ordering-board.js';
import { initAuditRepository } from './support/audit-repository.js';
import { otherReadDirs } from './support/read-dirs.js';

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
    assert.equal((await handOver([folder])).ok, true);
    assert.deepEqual(paths(harness.card('a')), [real]);
    assert.equal(harness.card('a').metadata.readFolders[0].by, 'owner');
    let call = await start();
    assert.deepEqual(otherReadDirs(call), [real]);
    assert.deepEqual(call.access_scope.folders.filter(item => item.handedOver), [{
      path: real,
      handedOver: true,
    }]);
  });

  it('are refused outside the managed artifacts of the card\'s own project, without opening a path that is not in them', async (t) => {
    let other = path.join(projectArtifacts('docs'), 'research');
    fs.mkdirSync(other, {
      recursive: true,
    });
    fs.symlinkSync(other, path.join(artifacts, 'link'));
    for (let dir of [other, path.join(artifacts, 'link'), artifacts, path.join(harness.dir, 'shop'), path.join(folder, '..', '..', 'docs', 'research')]) {
      await assert.rejects(handOver([dir]), /not inside the managed artifacts/, dir);
    }
    for (let dir of [path.join(artifacts, 'missing'), 'research', `${artifacts}/*`]) await assert.rejects(handOver([dir]), /readFolders refuses/, dir);
    await assert.rejects(handOver(folder), /must be a list/);
    let opened = t.mock.method(fs.promises, 'realpath');
    await assert.rejects(handOver([other]), /not inside the managed artifacts/);
    assert.deepEqual(opened.mock.calls.map(call => call.arguments[0]), [artifacts]);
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
    assert.deepEqual(otherReadDirs(call), []);
    assert.equal(call.access_scope.folders.some(item => item.handedOver), false);
  });

  it('are checked again at the start: a folder replaced by a link is dropped and reported', async () => {
    await handOver([folder]);
    fs.rmdirSync(folder);
    fs.symlinkSync(path.join(harness.dir, 'docs'), folder);
    let call = await start();
    assert.deepEqual(otherReadDirs(call), []);
    assert.deepEqual(call.access_scope.tools.warnings.map(item => item.code), ['folder_refused']);
  });

  it('pass to the child cards of the same project only', async () => {
    harness.readyCard('top', {
      projectId: 'shop',
      columnId: 'backlog',
    });
    await harness.service.updateWorkItem({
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

  it('written under an older version without a record of who handed them over are not passed, and reported', async () => {
    await handOver([folder]);
    let { callerStamps, ...metadata } = harness.card('a').metadata;
    assert.equal(callerStamps.readFolders.type, CALLER_TYPE.OWNER_PAGE);
    for (let readFolders of [undefined, { type: CALLER_TYPE.AGENT_RUN }]) {
      let card = harness.card('a');
      harness.sg.commit([{
        op: 'set',
        path: 'workflowCards/a',
        value: {
          ...card,
          metadata: {
            ...metadata,
            callerStamps: {
              readFolders,
            },
          },
        },
      }], 'test');
      let call = await start();
      assert.deepEqual(otherReadDirs(call), []);
      assert.deepEqual(harness.runOf('a').preparation.scope.tools.warnings.map(warning => warning.code), ['folder_refused']);
    }
  });

  it('that change during a run by whatever way are reported on the card', async () => {
    fs.mkdirSync(path.join(folder, 'notes'));
    let file = path.join(folder, 'notes', 'plan.txt');
    fs.writeFileSync(file, 'one');
    await handOver([folder]);
    let reasons = () => Object.values(harness.sg.get('workflowTransitions')).filter(event => event.cardId === 'a').map(event => event.reason).join('\n');
    await start();
    assert.equal(harness.runOf('a').folderCheck.changed, null);
    await harness.finish('a', 'Done.\nWORKFLOW_RESULT: completed');
    assert.deepEqual(harness.runOf('a').folderCheck.changed, []);
    assert.doesNotMatch(reasons(), /handed over for reading changed/);
    let { atime, mtime } = fs.statSync(file);
    for (let change of [
      () => {
        fs.writeFileSync(file, 'two');
        fs.utimesSync(file, atime, mtime);
      },
      () => fs.rmSync(folder, { recursive: true }),
    ]) {
      harness.patchCard('a', { columnId: 'in-progress', lifecycle: 'idle' });
      await start();
      assert.equal(harness.runOf('a').folderCheck.changed, null);
      change();
      await harness.finish('a', 'Done.\nWORKFLOW_RESULT: completed');
      assert.deepEqual(harness.runOf('a').folderCheck.changed, [fs.existsSync(folder) ? fs.realpathSync.native(folder) : path.join(fs.realpathSync.native(artifacts), 'research')]);
      assert.match(reasons(), /handed over for reading changed during the run: .*research/);
    }
  });

  describe('that cannot be compared', () => {
    let settle = async (folderCheck, timeoutMs) => {
      let run = Object.freeze({
        id: 'run',
        folderCheck: Object.freeze(folderCheck),
      });
      let { changed, unchecked } = (await settleHandedFolders([run], () => true, timeoutMs)).get('run');
      return {
        changed,
        unchecked,
      };
    };

    it('are reported as not checked when a folder inside cannot be read, and as changed when the run closed it', {
      skip: process.getuid?.() === 0,
    }, async () => {
      let inner = path.join(folder, 'closed');
      fs.mkdirSync(inner);
      let readable = await pinHandedFolders([folder]);
      fs.chmodSync(inner, 0);
      try {
        assert.deepEqual(await settle(readable), {
          changed: [folder],
          unchecked: [],
        });
        let unreadable = await pinHandedFolders([folder]);
        assert.equal(unreadable.folders[0].before, null);
        fs.chmodSync(inner, 0o755);
        assert.deepEqual(await settle(unreadable), {
          changed: [],
          unchecked: [folder],
        });
      } finally {
        fs.chmodSync(inner, 0o755);
      }
    });

    it('are reported as not checked when they hold too many files, and as changed when the part it looks at changed', async () => {
      for (let index = 0; index < 5001; index += 1) fs.writeFileSync(path.join(folder, `${index}.txt`), '');
      let check = await pinHandedFolders([folder]);
      assert.equal(check.folders[0].complete, false);
      assert.deepEqual(await settle(check), {
        changed: [],
        unchecked: [folder],
      });
      fs.writeFileSync(path.join(folder, 'new.txt'), '');
      assert.deepEqual((await settle(check)).changed, [folder]);
    });

    describe('because the file system does not answer', () => {
      let answers;
      let calls;

      // Every call on one of the folders waits until the test ends.
      function silence(t, dirs) {
        answers = [];
        calls = [];
        for (let method of ['realpath', 'stat', 'lstat']) {
          let original = fs.promises[method];
          t.mock.method(fs.promises, method, (target, ...rest) => {
            if (!dirs.includes(target)) return original.call(fs.promises, target, ...rest);
            calls.push(target);
            return new Promise((resolve, reject) => {
              answers.push(() => reject(new Error('late')));
            });
          });
        }
      }

      async function answer(t) {
        t.mock.restoreAll();
        for (let end of answers) end();
        await new Promise(resolve => setImmediate(resolve));
      }

      it('hold neither a start, the end of a run nor a hand-over', async (t) => {
        let real = fs.realpathSync.native(folder);
        await handOver([folder]);
        let check = await pinHandedFolders([real]);
        silence(t, [real]);
        try {
          assert.deepEqual(await settle(check, 20), {
            changed: [],
            unchecked: [real],
          });
          let { paths: usable, refused } = await currentHandedFolders(harness.card('a').metadata, artifacts, 20);
          assert.deepEqual([usable, refused], [[], [real]]);
          assert.equal((await pinHandedFolders([real], 20)).folders[0].before, null);
          assert.equal(calls.length, 1, 'one call for all of them while it hangs');
          await assert.rejects(checkedFolders([real], artifacts, 20), /does not answer/);
        } finally {
          await answer(t);
        }
        assert.ok((await pinHandedFolders([real])).folders[0].before, 'the place is free again');
      });

      it('keep only two calls open when many runs start at once, and leave the other folders of a card usable', async (t) => {
        let dirs = ['one', 'two', 'three', 'four', 'five'].map(name => path.join(fs.realpathSync.native(artifacts), name));
        for (let dir of dirs) fs.mkdirSync(dir);
        let [silent, ...healthy] = dirs;
        silence(t, [silent]);
        try {
          let { folders } = await pinHandedFolders(dirs, 300);
          assert.deepEqual(folders.filter(item => !item.before).map(item => item.path), [silent]);
          await handOver(healthy);
          let started = Date.now();
          await pinHandedFolders([silent], 2000);
          assert.ok(Date.now() - started < 500, 'a folder known to be silent holds nobody up again');
        } finally {
          await answer(t);
        }
        silence(t, [silent]);
        try {
          let [, , other] = await Promise.all([[silent], [silent], [healthy[0]]].map(item => pinHandedFolders(item, 300)));
          assert.ok(other.folders[0].before);
          assert.equal(calls.length, 1, 'two starts on one silent folder open one call');
        } finally {
          await answer(t);
        }
        silence(t, dirs);
        try {
          await Promise.all(dirs.map(dir => pinHandedFolders([dir], 20)));
          assert.equal(calls.length, 2);
        } finally {
          await answer(t);
        }
      });
    });

    it('are named in the history of the card', () => {
      assert.match(folderCheckText({
        changed: [],
        unchecked: ['/a'],
      }), /could not be fully checked for changes: \/a/);
      assert.equal(folderCheckText(undefined), '');
    });
  });
});
