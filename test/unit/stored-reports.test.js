import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { claudeRunGuard, decideToolUse } from '../../packages/agent-pool-mcp/src/runner/claude-run-guard.js';
import { normalizeWorkflowRunInput } from '../../src/iso/workflow-board.js';
import { OWNER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { prepareDelegationContext } from '../../src/node/team-memory/delegation-context.js';
import { closeBoards, openBoard, projectTurn } from './fixtures/card-ordering-board.js';
import { initAuditRepository } from './support/audit-repository.js';

const TABLE = '| Check | Result |\n| --- | --- |\n'.concat('| a step of the review | as expected |\n'.repeat(300));
const DEFECT = 'Defect W1: the default entries are lost on a restart.';
const LONG_REPORT = `${TABLE}\n${DEFECT}\n\nWORKFLOW_RESULT: failed`;

const FINISHED = 500;
const COLUMNS = {
  orchestrate: 'ready',
  execute: 'in-progress',
  audit: 'quality-audit',
};

describe('the reports an orchestrator gets', () => {
  let harness;
  let artifacts;

  beforeEach(async () => {
    harness = openBoard();
    for (let id of ['shop', 'docs']) initAuditRepository(path.join(harness.dir, id));
    harness.sg.setSettings({
      projectsRoot: harness.dir,
    });
    artifacts = path.join(harness.dir, '.agent-workspaces', 'artifacts');
    // `a`, `b` in shop and `other` in docs are siblings below MAIN's task; an orchestrator turn runs on `a`.
    await projectTurn(harness);
    let split = await harness.call('a', {
      action: 'decompose',
      cardId: 'a',
      childColumnId: 'backlog',
      childItems: [{
        id: 'a-child',
        title: 'Part of a',
        projectId: 'shop',
        owner: 'orchestrator',
        acceptanceCriteria: ['Done'],
        domain: 'backend',
      }],
    });
    assert.equal(split.ok, true, JSON.stringify(split));
    await harness.finish('a', 'WAIT_FOR: a-child | the part\nWORKFLOW_RESULT: completed');
  });

  afterEach(closeBoards);

  function report(cardId, stage, text) {
    let { sg, clock } = harness;
    let chat = sg.createChat({
      name: `${stage} ${cardId}`,
    }, 'test');
    let taskId = `task-${stage}-${cardId}`;
    sg.appendChatMessage(chat.id, {
      role: 'agent',
      taskId,
      text,
    });
    let at = clock.value++;
    let id = `run-${stage}-${cardId}`;
    sg.commit([
      {
        op: 'set',
        path: `workflowRuns/${id}`,
        value: {
          id,
          cardId,
          boardId: harness.board.id,
          status: 'completed',
          taskIds: [taskId],
          sessionChatId: chat.id,
          roleRouting: {
            stage,
          },
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        },
      },
    ], 'test');
    return id;
  }

  // A split card closes; here it goes on in the column of the given stage.
  async function turn(stage = 'orchestrate') {
    let running = harness.runOf('a');
    if (running?.status === 'running') await harness.finish('a', 'WORKFLOW_RESULT: completed');
    harness.patchCard('a', {
      columnId: COLUMNS[stage],
      lifecycle: 'idle',
    });
    let before = harness.pool.calls.length;
    let result = await harness.service.orchestrateWorkItem({
      cardId: 'a',
      force: true,
    });
    assert.equal(harness.pool.calls.length, before + 1, JSON.stringify(result.sideEffects));
    let call = harness.pool.calls.at(-1);
    assert.equal(call.stage, stage);
    return call;
  }

  let folderOf = (cardId, project = 'shop') => path.join(artifacts, project, `${cardId}+results`);

  it('name the full copy of its own card\'s cut report, which holds what the cut lost', async () => {
    let run = report('a', 'audit', LONG_REPORT);
    let call = await turn();
    let file = path.join(folderOf('a'), 'reports', `audit-${run}.md`);
    assert.equal(fs.readFileSync(file, 'utf8'), LONG_REPORT);
    for (let part of [
      file,
      crypto.createHash('sha256').update(LONG_REPORT).digest('hex'),
      'read the file in fullReport only if available and permitted',
      'hostChecks lists recorded results',
    ]) assert.ok(call.prompt.includes(part), part);
    assert.ok(call.read_dirs.includes(path.dirname(file)));
  });

  it('hold a short start and the full report of a card below, and leave a report under the limit whole', async () => {
    let audit = report('a-child', 'audit', LONG_REPORT);
    report('a-child', 'execute', 'All done.\nWORKFLOW_RESULT: completed');
    let call = await turn();
    let line = call.prompt.split('\n').find(item => item.startsWith('{') && item.includes(audit));
    let entry = JSON.parse(line);
    assert.deepEqual([entry.card, entry.stage, entry.verdict, entry.characters], ['a-child', 'audit', 'fail', LONG_REPORT.length]);
    assert.ok(entry.start.length <= 400);
    assert.equal(fs.readFileSync(entry.fullReport.path, 'utf8'), LONG_REPORT);
    assert.match(call.prompt, /"start":"All done\./);
    assert.ok(call.read_dirs.includes(path.dirname(entry.fullReport.path)));
    assert.equal(call.read_dirs.includes(folderOf('a-child')), false, 'not the tool results of the card below');
  });

  it('never include a sibling, a card of another project or a card that only claims to lie below', async () => {
    for (let id of ['b', 'other', 'task']) report(id, 'execute', LONG_REPORT);
    harness.patchCard('b', {
      parentCardId: 'a',
    }, {
      rootCardId: 'a',
    });
    let call = await turn();
    assert.equal(call.prompt.includes(DEFECT), false);
    for (let [id, project] of [['b', 'shop'], ['other', 'docs'], ['task', 'shop']]) {
      assert.equal(call.prompt.includes(`run-execute-${id}`), false, id);
      assert.equal(fs.existsSync(folderOf(id, project)), false, id);
      assert.equal(call.read_dirs?.some(dir => dir.startsWith(folderOf(id, project))) ?? false, false, id);
    }
  });

  it('are held for reading only, and a link out of them is refused', async () => {
    report('a-child', 'audit', LONG_REPORT);
    let call = await turn();
    let reports = path.join(folderOf('a-child'), 'reports');
    let real = fs.realpathSync.native(reports);
    let guard = claudeRunGuard({
      stage: 'orchestrate',
      provider: 'claude',
      scope: {
        ...call.access_scope,
        folders: call.access_scope.folders.map(folder => ({
          ...folder,
          path: folder.path === reports ? real : folder.path,
        })),
      },
    });
    let decide = (tool, file) => decideToolUse({
      tool_name: tool,
      tool_input: {
        file_path: file,
      },
      cwd: harness.dir,
    }, guard);
    fs.writeFileSync(path.join(harness.dir, 'private.txt'), 'x');
    fs.symlinkSync(path.join(harness.dir, 'private.txt'), path.join(reports, 'link.md'));
    assert.equal(decide('Read', path.join(real, fs.readdirSync(reports).find(name => name.startsWith('audit')))), null);
    assert.ok(decide('Read', path.join(real, 'link.md')));
    assert.ok(decide('Write', path.join(real, 'new.md')));
  });

  it('say why a full copy is missing, and the turn starts all the same', async (t) => {
    report('a', 'audit', LONG_REPORT);
    report('a-child', 'audit', LONG_REPORT);
    t.mock.method(fs.promises, 'writeFile', async () => {
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    });
    let call = await turn();
    assert.equal(call.prompt.match(/"notStored":"the disk is full"/g).length, 2);
  });

  it('give a working run its own card\'s folder, and an audit none', async () => {
    let own = folderOf('a');
    assert.ok((await turn()).access_scope.folders.some(folder => folder.path === own && folder.handedOver));
    for (let [stage, readable] of [['execute', true], ['audit', false]]) {
      let call = await turn(stage);
      assert.equal(call.access_scope.folders?.some(folder => folder.path === own) ?? false, readable, stage);
      assert.equal(call.read_dirs?.includes(own) ?? false, readable, stage);
    }
  });

  it('give MAIN neither stored results nor full reports', async () => {
    report('task', 'audit', LONG_REPORT);
    report('a', 'audit', LONG_REPORT);
    harness.patchCard('task', {
      columnId: 'ready',
      lifecycle: 'idle',
    });
    let before = harness.pool.calls.length;
    let result = await harness.service.orchestrateWorkItem({
      cardId: 'task',
      force: true,
    });
    assert.equal(harness.pool.calls.length, before + 1, JSON.stringify(result.sideEffects));
    assert.equal(harness.runOf('task').projectOrchestrator, 'main');
    let call = harness.pool.calls.at(-1);
    assert.equal(call.access_scope.working, false);
    assert.equal((call.read_dirs ?? []).some(dir => dir.includes('+results')), false);
    assert.equal(call.prompt.includes('fullReport'), false);
    assert.equal(fs.existsSync(folderOf('task')) || fs.existsSync(folderOf('a')), false);
  });

  it('come with the card\'s folder only on a provider that can be given one', async () => {
    for (let [provider, given] of [['claude', true], ['codex', false]]) {
      let args = {
        stage: 'execute',
        route: {
          provider,
        },
      };
      await prepareDelegationContext(harness.sg, args, {
        source: 'workflow_board',
        contextChatId: null,
        contextChat: null,
        projectId: 'shop',
        teamMemory: null,
        workspace: null,
        config: {},
        resultsFolder: {
          dir: folderOf('a'),
          reports: [],
        },
      });
      assert.equal(args.access_scope.folders?.some(folder => folder.path === folderOf('a')) ?? false, given, provider);
    }
  });

  describe('and the cleanup of tool results', () => {
    let finishedAt = id => harness.service.resultsFolderOf('a').finishedAt(`${id}+results`);
    let place = (id, columnId, metadata) => harness.patchCard(id, {
      columnId,
      lifecycle: 'idle',
    }, {
      enteredColumnAt: FINISHED,
      ...metadata,
    });

    it('count a card as finished only when it is done, rejected or deleted', () => {
      // The card above changed its column last when this one was closed.
      harness.patchCard('task', {}, { enteredColumnAt: FINISHED });
      for (let [columnId, expected] of [['done', FINISHED], ['rejected', FINISHED], ['ready', null], ['in-progress', null], ['quality-audit', null], ['backlog', null]]) {
        place('b', columnId);
        assert.equal(finishedAt('b'), expected, columnId);
      }
    });

    describe('count a finished card as open', () => {
      let question = {
        escalation: {
          kind: 'needs_human',
          detail: 'Which colour?',
        },
      };
      let paused = {
        blockers: [OWNER_PAUSE_REASON],
      };
      let flagged = {
        recoveryFlags: ['blocked'],
      };
      // `leaf` lies below `middle`, `middle` below `top`.
      beforeEach(() => {
        for (let [id, parentCardId] of [['top', null], ['middle', 'top'], ['leaf', 'middle']]) {
          harness.readyCard(id, {
            projectId: 'shop',
            ...(parentCardId ? {
              parentCardId,
            } : {}),
          });
          place(id, 'done');
        }
        assert.equal(harness.card('leaf').metadata.rootCardId, 'top');
        assert.equal(finishedAt('leaf'), FINISHED);
      });

      for (let id of ['leaf', 'middle', 'top']) {
        for (let [name, patch, metadata] of [
          ['a pause by the owner', paused, {}],
          ['the blocked flag', flagged, {}],
          ['an open question to the owner', {}, question],
        ]) {
          it(`while ${name} holds ${id === 'leaf' ? 'it' : `the ${id} card above it`}`, () => {
            harness.patchCard(id, patch, metadata);
            assert.equal(finishedAt('leaf'), null);
          });
        }
      }

      it('while a run works on it', () => {
        let run = report('leaf', 'execute', 'Going on.');
        assert.equal(finishedAt('leaf'), FINISHED);
        harness.sg.merge(`workflowRuns/${run}`, {
          status: 'running',
        }, 'test');
        assert.equal(finishedAt('leaf'), null);
      });

      it('while the time it was finished is not in the past', () => {
        for (let at of [0, -1, harness.clock.value + 1_000_000]) {
          place('leaf', 'done', {
            enteredColumnAt: at,
          });
          assert.equal(finishedAt('leaf'), null, String(at));
        }
      });
    });

    it('count a deleted card from its deletion, and not at all when the time was not recorded', () => {
      let run = report('b', 'execute', 'Done.');
      let before = harness.clock.value;
      harness.service.deleteWorkItem({
        cardId: 'b',
        force: true,
      });
      let { deletedCard } = harness.sg.get(`workflowRuns/${run}`);
      assert.ok(deletedCard.deletedAt >= before);
      assert.equal(finishedAt('b'), deletedCard.deletedAt);
      assert.equal(normalizeWorkflowRunInput(harness.sg.get(`workflowRuns/${run}`)).deletedCard.deletedAt, deletedCard.deletedAt, 'kept when a run is loaded or written again');
      harness.sg.merge(`workflowRuns/${run}`, {
        deletedCard: {
          ...deletedCard,
          deletedAt: undefined,
        },
      }, 'test');
      assert.equal(finishedAt('b'), null);
    });

    it('count no card whose state cannot be read, and none that shares its folder name with an open card', () => {
      assert.equal(finishedAt('never-seen'), null);
      place('b', 'done', {
        enteredColumnAt: undefined,
      });
      assert.equal(finishedAt('b'), null, 'no time');
      place('b', 'done');
      let card = harness.card('b');
      harness.sg.commit([
        {
          op: 'set',
          path: 'workflowCards/B',
          value: {
            ...card,
            id: 'B',
            columnId: 'ready',
          },
        },
      ], 'test');
      assert.equal(finishedAt('b'), null, 'the same folder name');
      harness.patchCard('B', {
        columnId: 'done',
        boardId: 'gone',
      });
      assert.equal(finishedAt('b'), null, 'a board that is gone');
    });
  });
});
