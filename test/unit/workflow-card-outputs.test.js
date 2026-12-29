import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { declaredOutputs, freeOutputsDir, pinOutputs, redeclaredOutputs } from '../../src/node/workflow-card-outputs.js';
import { cardOutputsFolder, preserveCardEvidence } from '../../src/node/workflow-worktree.js';
import { closeBoards, HUMAN, openBoard } from './fixtures/card-ordering-board.js';
import { initAuditRepository } from './support/audit-repository.js';
import { otherReadDirs } from './support/read-dirs.js';

const REPORT = 'tmp/report.md';
const DECLARED = `The report is written.\nOUTPUT_FILE: ${REPORT}\nWORKFLOW_RESULT: completed`;

// The whole path of one card with real Git worktrees: execute, audit, commit decision, close.
describe('output files of a card', () => {
  let harness;
  let repo;

  beforeEach(() => {
    harness = openBoard();
    harness.service.updateWorkflowBoard({
      automation: {
        worktreeIsolation: true,
      },
    }, {
      gatedBy: 'board.control',
    });
    repo = initAuditRepository(path.join(harness.dir, 'shop'));
    fs.appendFileSync(path.join(repo, '.git/info/exclude'), 'tmp/\n');
  });

  afterEach(closeBoards);

  function write(root, name, text) {
    fs.mkdirSync(path.dirname(path.join(root, name)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(root, name), text);
  }

  function lastPrompt() {
    return harness.pool.calls.at(-1).prompt;
  }

  function stageRun(cardId, stage) {
    return Object.values(harness.sg.get('workflowRuns')).find(run => run.cardId === cardId && run.routing.stage === stage);
  }

  function addCard(id, parentCardId = null) {
    harness.readyCard(id, {
      projectId: 'shop',
      columnId: 'in-progress',
      assignedAgent: 'backend-engineer',
      parentCardId,
    });
  }

  async function execute(id, answer, files) {
    if (!harness.sg.get(`workflowCards/${id}`)) addCard(id);
    await harness.service.orchestrateWorkItem({
      cardId: id,
      force: true,
    });
    let root = harness.card(id).metadata.worktree.path;
    for (let [name, text] of Object.entries(files)) write(root, name, text);
    await harness.finish(id, answer);
    return root;
  }

  async function startAudit(id) {
    harness.patchCard(id, {
      columnId: 'quality-audit',
      lifecycle: 'idle',
      assignedAgent: 'code-reviewer',
    });
    await harness.service.orchestrateWorkItem({
      cardId: id,
      force: true,
    });
    assert.equal(harness.runOf(id).routing.stage, 'audit');
  }

  async function endAudit(id, text) {
    let [taskId] = harness.runOf(id).taskIds;
    let drive = () => harness.service.reconcileWorkflowRuntimeTasks({
      boardId: harness.board.id,
    }, new Map([[taskId, {
      id: taskId,
      status: 'completed',
      events: [
        {
          text,
        },
      ],
    }]]), {
      drive: true,
    });
    await drive();
    return drive;
  }

  async function close(id, drive, reason = 'The result is a report.') {
    let decided = await harness.service.commitCardForCard({
      cardId: id,
      decision: 'no_commit',
      reason,
    }, HUMAN);
    assert.equal(decided.ok, true, JSON.stringify(decided));
    await drive();
    assert.equal(harness.card(id).columnId, 'done');
  }

  async function passAndClose(id) {
    await close(id, await endAudit(id, 'Read everything.\nCOMPLETION_PROOF: PASS'));
  }

  function assertWorktreeKept(id, root, detail) {
    assert.ok(fs.existsSync(path.join(root, REPORT)), 'the file is still in the worktree');
    let { worktree, returns } = harness.card(id).metadata;
    assert.equal(worktree.retained.code, 'outputs');
    assert.match(worktree.retained.detail, detail);
    assert.match(returns.find(event => event.eventId === 'worktree-retained:outputs').detail, detail);
  }

  it('gives a declared ignored file to the audit and keeps it after the worktree is removed', async () => {
    let root = await execute('a', DECLARED, {
      [REPORT]: 'findings\n',
    });
    assert.match(lastPrompt(), /OUTPUT_FILE: <path relative to the worktree>/);
    await startAudit('a');
    let [pinned] = harness.runOf('a').auditRevision.outputs.files;
    assert.equal(pinned.path, REPORT);
    assert.ok(lastPrompt().includes(`${REPORT} (sha256 ${pinned.sha256})`), 'the auditor is told the file and its hash');

    await passAndClose('a');

    assert.equal(fs.existsSync(root), false, 'the worktree is gone');
    let { outputs, worktree } = harness.card('a').metadata;
    assert.equal(worktree, undefined);
    assert.equal(outputs.dir, path.join(repo, '.agent-portal-worktrees/evidence/a'));
    assert.equal(fs.readFileSync(path.join(outputs.dir, REPORT), 'utf8'), 'findings\n');
    assert.deepEqual(outputs.files, [pinned]);
  });

  describe('with a projects root in the settings', () => {
    let artifacts;

    beforeEach(() => {
      harness.sg.setSettings({
        projectsRoot: harness.dir,
      });
      artifacts = path.join(harness.dir, '.agent-workspaces/artifacts/shop');
    });

    async function deliver(id, text) {
      let root = await execute(id, DECLARED, {
        [REPORT]: text,
      });
      await startAudit(id);
      await passAndClose(id);
      assert.equal(fs.existsSync(root), false, 'the worktree is gone');
      return harness.card(id).metadata.outputs;
    }

    it('keeps the audited files outside every repository and names the runs they come from', async () => {
      let outputs = await deliver('a', 'findings\n');
      assert.equal(outputs.dir, path.join(artifacts, 'a'));
      assert.equal(fs.readFileSync(path.join(outputs.dir, REPORT), 'utf8'), 'findings\n');
      assert.equal(outputs.runId, stageRun('a', 'execute').id);
      assert.equal(outputs.auditRunId, stageRun('a', 'audit').id);
      assert.ok(outputs.keptAt);
      assert.equal(fs.existsSync(path.join(repo, '.agent-portal-worktrees/evidence')), false);
    });

    it('never writes over bytes kept before', async () => {
      write(path.join(artifacts, 'a'), REPORT, 'an earlier delivery\n');
      let outputs = await deliver('a', 'findings\n');
      assert.equal(outputs.dir, path.join(artifacts, 'a-2'));
      assert.equal(fs.readFileSync(path.join(outputs.dir, REPORT), 'utf8'), 'findings\n');
      assert.equal(fs.readFileSync(path.join(artifacts, 'a', REPORT), 'utf8'), 'an earlier delivery\n');
    });

    it('keeps a file apart from an earlier one whose name its folder needs, and the other way round', async () => {
      write(path.join(artifacts, 'a'), path.dirname(REPORT), 'an earlier delivery\n');
      assert.equal((await deliver('a', 'findings\n')).dir, path.join(artifacts, 'a-2'));
      write(path.join(artifacts, 'b', REPORT), 'part.md', 'an earlier delivery\n');
      assert.equal((await deliver('b', 'findings\n')).dir, path.join(artifacts, 'b-2'));
    });

    it('ends the pass while the artifacts folder cannot be read, and keeps the files once it can', async () => {
      let root = await execute('a', DECLARED, {
        [REPORT]: 'findings\n',
      });
      await startAudit('a');
      await endAudit('a', 'Read everything.\nCOMPLETION_PROOF: PASS');
      let plain = await execute('b', 'Nothing to change.\nWORKFLOW_RESULT: completed', {});
      await startAudit('b');
      let drive = await endAudit('b', 'Read everything.\nCOMPLETION_PROOF: PASS');
      let folder = path.dirname(artifacts);
      fs.mkdirSync(folder, {
        recursive: true,
      });
      fs.chmodSync(folder, 0);
      try {
        for (let cardId of ['a', 'b']) {
          let decided = await harness.service.commitCardForCard({
            cardId,
            decision: 'no_commit',
            reason: 'The result is a report.',
          }, HUMAN);
          assert.equal(decided.ok, true, JSON.stringify(decided));
        }
        await drive();

        assert.equal(harness.card('b').columnId, 'done');
        assert.equal(fs.existsSync(plain), false, 'the card without files gives its worktree up');
        assertWorktreeKept('a', root, /output files cannot be kept: .*report\.md cannot be read/);
      } finally {
        fs.chmodSync(folder, 0o755);
      }

      harness.clock.value += 10 * 60_000;
      await drive();
      await drive();
      let { outputs, worktree } = harness.card('a').metadata;
      assert.equal(worktree, undefined);
      assert.equal(fs.existsSync(root), false);
      assert.equal(fs.readFileSync(path.join(outputs.dir, REPORT), 'utf8'), 'findings\n');
    });

    it('takes a further folder only for other files, and not without end', async () => {
      write(repo, REPORT, 'findings\n');
      let pinned = await pinOutputs(repo, [REPORT]);
      let dir = path.join(artifacts, 'a');
      write(dir, REPORT, 'findings\n');
      assert.equal(await freeOutputsDir(dir, pinned), dir);

      fs.linkSync(path.join(dir, REPORT), path.join(dir, 'tmp/second-name.md'));
      await assert.rejects(freeOutputsDir(dir, pinned), /is a hard link/);

      fs.rmSync(dir, {
        recursive: true,
      });
      for (let count = 1; count <= 100; count += 1) write(count === 1 ? dir : `${dir}-${count}`, REPORT, 'other\n');
      await assert.rejects(freeOutputsDir(dir, pinned), /99 folders after it hold other files/);
    });

    it('keeps the worktree when the artifacts folder leads elsewhere', async () => {
      let elsewhere = path.join(harness.dir, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.mkdirSync(path.dirname(artifacts), {
        recursive: true,
      });
      fs.symlinkSync(elsewhere, artifacts);
      let root = await execute('a', DECLARED, {
        [REPORT]: 'findings\n',
      });
      await startAudit('a');
      await passAndClose('a');
      assertWorktreeKept('a', root, /through a link/);
      assert.deepEqual(fs.readdirSync(elsewhere), []);
    });
  });

  describe('after a copy that failed', () => {
    let evidence;
    let root;

    // The evidence folder of the card is a file, so nothing can be copied to it.
    beforeEach(async () => {
      evidence = path.join(repo, '.agent-portal-worktrees/evidence');
      write(evidence, 'a', 'a file where the folder belongs');
      root = await execute('a', DECLARED, {
        [REPORT]: 'findings\n',
      });
      await startAudit('a');
      await passAndClose('a');
      assertWorktreeKept('a', root, /output files were not copied/);
    });

    async function laterPass() {
      harness.clock.value += 10 * 60_000;
      await harness.service.reconcileWorkflowRuntimeTasks({
        boardId: harness.board.id,
      }, new Map(), {
        drive: true,
      });
    }

    function dependent(columnId) {
      if (!harness.sg.get('workflowCards/next')) addCard('next');
      harness.patchCard('next', {
        columnId,
        lifecycle: 'blocked',
        dependsOn: [
          {
            cardId: 'a',
          },
        ],
      });
    }

    it('ends the hold when the card closes again and its files are kept, also while an open card depends on it', async () => {
      fs.rmSync(path.join(evidence, 'a'));
      dependent('in-progress');
      harness.patchCard('a', {
        columnId: 'quality-audit',
        lifecycle: 'idle',
      });
      await laterPass();
      assert.equal(harness.card('a').columnId, 'done');

      let { outputs, worktree } = harness.card('a').metadata;
      assert.equal(fs.readFileSync(path.join(outputs.dir, REPORT), 'utf8'), 'findings\n');
      assert.equal(worktree.path, root);
      assert.equal(worktree.retained, undefined);

      dependent('done');
      await laterPass();
      assert.equal(harness.card('a').metadata.worktree, undefined);
      assert.equal(fs.existsSync(root), false);
    });

    it('ends an earlier hold that has no files left to copy', async () => {
      let { paths, passed, ...delivered } = harness.card('a').metadata.outputs;
      harness.patchCard('a', {}, {
        outputs: {
          ...delivered,
          dir: path.join(evidence, 'a-2'),
          files: passed.files,
        },
      });
      write(path.join(evidence, 'a-2'), REPORT, 'findings\n');

      await laterPass();
      assert.equal(harness.card('a').metadata.worktree?.retained, undefined);
      await laterPass();
      assert.equal(harness.card('a').metadata.worktree, undefined);
      assert.equal(fs.existsSync(root), false);
    });

    it('shows the reason of the last try', async () => {
      fs.rmSync(path.join(evidence, 'a'));
      write(root, REPORT, 'changed later\n');

      await laterPass();

      let { retained } = harness.card('a').metadata.worktree;
      assert.equal(retained.code, 'outputs');
      assert.match(retained.detail, /is not the version that passed the audit/);
      assert.ok(fs.existsSync(path.join(root, REPORT)));
    });
  });

  it('lets the cards split from the same task read the kept files, and no card that only claims the parent', async () => {
    harness.readyCard('top', {
      projectId: 'shop',
      columnId: 'backlog',
    });
    let split = await harness.service.decomposeWorkItem({
      cardId: 'top',
      childColumnId: 'in-progress',
      childItems: ['a', 'b', 'c'].map(id => ({
        id,
        title: `Part ${id}`,
        assignedAgent: 'backend-engineer',
        acceptanceCriteria: ['Done'],
      })),
    }, HUMAN);
    assert.equal(split.ok, true, JSON.stringify(split));
    await execute('a', DECLARED, {
      [REPORT]: 'findings\n',
    });
    await startAudit('a');
    await passAndClose('a');
    let { dir } = harness.card('a').metadata.outputs;

    await harness.service.orchestrateWorkItem({
      cardId: 'b',
      force: true,
    });
    assert.deepEqual(otherReadDirs(harness.pool.calls.at(-1)), [dir]);
    assert.ok(lastPrompt().includes(`- a: ${path.join(dir, REPORT)}`));

    harness.patchCard('a', {}, {
      outputs: {
        paths: [REPORT],
      },
      worktree: {
        retained: {
          code: 'outputs',
          detail: `output file ${REPORT} is larger than 64 MB`,
        },
      },
    });
    await harness.service.orchestrateWorkItem({
      cardId: 'c',
      force: true,
    });
    assert.ok(lastPrompt().includes(`- a: not delivered, output file ${REPORT} is larger than 64 MB\n`));

    addCard('stranger', 'top');
    await harness.service.orchestrateWorkItem({
      cardId: 'stranger',
      force: true,
    });
    assert.deepEqual(otherReadDirs(harness.pool.calls.at(-1)), []);
    assert.equal(lastPrompt().includes(dir), false);
  });

  it('keeps the worktree when a declared file changed after the audit started', async () => {
    let root = await execute('a', DECLARED, {
      [REPORT]: 'findings\n',
    });
    await startAudit('a');
    write(root, REPORT, 'other findings\n');
    await passAndClose('a');
    assertWorktreeKept('a', root, /tmp\/report\.md is not the version that passed the audit/);
    assert.equal(harness.card('a').metadata.outputs.dir, undefined);
  });

  it('keeps the worktree when the copy fails, and when the evidence folder leads elsewhere', async () => {
    let evidence = path.join(repo, '.agent-portal-worktrees/evidence');
    let root = await execute('a', DECLARED, {
      [REPORT]: 'findings\n',
    });
    write(evidence, 'a', 'a file where the folder belongs');
    await startAudit('a');
    await passAndClose('a');
    assertWorktreeKept('a', root, /output files were not copied/);

    let elsewhere = path.join(harness.dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(evidence, 'b'));
    let second = await execute('b', DECLARED, {
      [REPORT]: 'findings\n',
    });
    await startAudit('b');
    await passAndClose('b');
    assertWorktreeKept('b', second, /through a link/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });

  it('tells the auditor which declared file is refused and keeps the worktree', async () => {
    let root = await execute('a', `${DECLARED}\nOUTPUT_FILE: ../outside.md`, {
      [REPORT]: 'findings\n',
    });
    await startAudit('a');
    assert.match(lastPrompt(), /\.\.\/outside\.md: not accepted, it is not a plain path inside the worktree/);
    await passAndClose('a');
    assertWorktreeKept('a', root, /outside\.md is not a plain path/);
  });

  it('delivers nothing after a later audit that ended without a verdict', async () => {
    let root = await execute('a', DECLARED, {
      [REPORT]: 'good\n',
    });
    await startAudit('a');
    await endAudit('a', 'Read everything.\nCOMPLETION_PROOF: PASS');
    write(root, REPORT, 'BAD\n');
    await startAudit('a');
    let drive = await endAudit('a', 'I looked around.');
    let decided = await harness.service.commitCardForCard({
      cardId: 'a',
      decision: 'no_commit',
      reason: 'The result is a report.',
    }, HUMAN);
    assert.equal(decided.error, 'audit_required');
    await drive();
    assert.notEqual(harness.card('a').columnId, 'done');
    assert.equal(fs.readFileSync(path.join(root, REPORT), 'utf8'), 'BAD\n');
    assert.equal(fs.existsSync(path.join(repo, '.agent-portal-worktrees/evidence/a')), false);
  });

  it('closes a card whose file cannot be checked, and the other cards of the same pass', async () => {
    let root = await execute('a', DECLARED, {
      [REPORT]: 'findings\n',
    });
    await startAudit('a');
    await endAudit('a', 'COMPLETION_PROOF: PASS');
    fs.truncateSync(path.join(root, REPORT), 600 * 1024 * 1024);
    let second = await execute('b', DECLARED, {
      [REPORT]: 'findings\n',
    });
    await startAudit('b');
    let drive = await endAudit('b', 'COMPLETION_PROOF: PASS');
    await harness.service.commitCardForCard({
      cardId: 'a',
      decision: 'no_commit',
      reason: 'The result is a report.',
    }, HUMAN);
    await close('b', drive);
    assert.equal(harness.card('a').columnId, 'done');
    assertWorktreeKept('a', root, /larger than 64 MB/);
    assert.equal(fs.existsSync(second), false);
  });

  it('keeps the worktree with the reason when the answer only mentions an ignored file', async () => {
    let root = await execute('a', `I read tmp/notes.md.\n${DECLARED}`, {
      [REPORT]: 'findings\n',
      'tmp/notes.md': 'notes\n',
    });
    await startAudit('a');
    await passAndClose('a');
    assert.equal(harness.card('a').columnId, 'done');
    assert.equal(fs.readFileSync(path.join(root, 'tmp/notes.md'), 'utf8'), 'notes\n');
    assert.equal(harness.card('a').metadata.worktree.retained.code, 'ignored_files');
    assert.deepEqual(harness.card('a').metadata.outputs.files.map(file => file.path), [REPORT]);
  });

  it('keeps undeclared ignored files, and any worktree an open card depends on, after a no-commit decision', async () => {
    let pictures = await execute('a', 'The pictures are in tmp/references/.\nWORKFLOW_RESULT: completed', {
      'tmp/references/one.png': 'picture',
      'tmp/references/references.md': 'sources',
    });
    let hidden = await execute('c', 'Done.\nWORKFLOW_RESULT: completed', {
      'tmp/run/node_modules/report.md': 'only here',
      'tmp/.DS_Store/report.md': 'only here',
    });
    let empty = await execute('b', 'Checked.\nWORKFLOW_RESULT: completed', {});
    addCard('next');
    harness.patchCard('next', {
      lifecycle: 'blocked',
      dependsOn: [
        {
          cardId: 'b',
        },
      ],
    });
    for (let id of ['a', 'b', 'c']) {
      await startAudit(id);
      let drive = await endAudit(id, 'COMPLETION_PROOF: PASS');
      await close(id, drive, 'No commit: tmp/ is ignored. Keep tmp/references/ until the next card is done.');
      await drive();
    }
    assert.equal(fs.readFileSync(path.join(pictures, 'tmp/references/one.png'), 'utf8'), 'picture');
    assert.equal(harness.card('a').metadata.worktree.retained.code, 'ignored_files');
    assert.equal(harness.card('c').metadata.worktree.retained.code, 'ignored_files');
    assert.ok(fs.existsSync(path.join(hidden, 'tmp/.DS_Store/report.md')));
    assert.ok(fs.existsSync(empty));
    assert.equal(harness.card('b').metadata.worktree.path, empty);
    assert.equal(harness.card('b').metadata.worktree.retained, undefined);
  });

  it('takes the outputs from no caller', () => {
    harness.readyCard('a', {
      metadata: {
        outputs: {
          dir: '/',
          files: [],
        },
      },
    });
    assert.equal(harness.card('a').metadata.outputs, undefined);
  });
});

describe('output file declarations', () => {
  let root;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'card-outputs-')));
    fs.mkdirSync(path.join(root, 'tmp'));
  });

  afterEach(() => fs.rmSync(root, {
    recursive: true,
    force: true,
  }));

  it('keeps the earlier deliveries on the card when a run declares files again', () => {
    let first = {
      dir: '/kept/a',
      files: [],
    };
    let again = redeclaredOutputs(first, ['b.md'], 'run-2');
    assert.deepEqual(again, {
      paths: ['b.md'],
      runId: 'run-2',
      earlier: [first],
    });
    assert.deepEqual(redeclaredOutputs(again, ['c.md'], 'run-3').earlier, [first]);
  });

  it('ignores a line inside a code block', () => {
    assert.deepEqual(declaredOutputs('Write it so:\n```text\nOUTPUT_FILE: tmp/example.md\n```\nOUTPUT_FILE: tmp/real.md'), ['tmp/real.md']);
    assert.deepEqual(declaredOutputs('~~~\nOUTPUT_FILE: tmp/example.md\n~~~'), []);
  });

  it('checks a large file in pieces and refuses one over the limit with its reason', async () => {
    fs.writeFileSync(path.join(root, 'tmp/long.txt'), `eyJ${'a'.repeat(8 * 1024 * 1024)}`);
    fs.writeFileSync(path.join(root, 'tmp/late.txt'), `${'x '.repeat(300 * 1024)}ghp_${'a1B2'.repeat(9)}`);
    let piece = 256 * 1024;
    fs.writeFileSync(path.join(root, 'tmp/split.txt'), `${' '.repeat(piece - 10)}ghp_${'a1B2'.repeat(9)}`);
    fs.writeFileSync(path.join(root, 'tmp/huge.bin'), '');
    fs.truncateSync(path.join(root, 'tmp/huge.bin'), 600 * 1024 * 1024);
    let { files, refused } = await pinOutputs(root, ['tmp/long.txt', 'tmp/late.txt', 'tmp/split.txt', 'tmp/huge.bin']);
    assert.deepEqual(files.map(file => file.path), ['tmp/long.txt']);
    assert.deepEqual(refused.map(file => file.reason), [
      'contains a secret (access key)', 'contains a secret (access key)', 'is larger than 64 MB',
    ]);
  });

  it('leaves no foreign bytes in the evidence folder when the file changes before the copy', async () => {
    fs.writeFileSync(path.join(root, 'tmp/a.md'), 'audited');
    let { files: [pinned] } = await pinOutputs(root, ['tmp/a.md']);
    let copy = () => preserveCardEvidence({
      dir: cardOutputsFolder(root, 'a').dir,
      worktreePath: root,
      paths: ['tmp/a.md'],
      hashOf: () => pinned.sha256,
    });
    assert.equal((await copy()).ok, true);
    fs.writeFileSync(path.join(root, 'tmp/a.md'), 'foreign');
    let result = await copy();
    assert.equal(result.ok, false);
    assert.match(result.detail, /tmp\/a\.md changed/);
    let kept = path.join(cardOutputsFolder(root, 'a').dir, 'tmp');
    assert.deepEqual(fs.readdirSync(kept), ['a.md']);
    assert.equal(fs.readFileSync(path.join(kept, 'a.md'), 'utf8'), 'audited');
  });

  it('refuses the names and contents of credentials', async () => {
    let token = `ghp_${'a1B2'.repeat(9)}`;
    let secrets = {
      '.npmrc': 'x',
      'tmp/credentials.json': '{}',
      'tmp/ID_RSA': 'x',
      'tmp/key.txt': '-----BEGIN PRIVATE KEY-----\nx',
      'tmp/wide.txt': Buffer.from(token, 'utf16le'),
      'tmp/env.txt': 'password = "abc12345678"',
    };
    for (let [name, body] of Object.entries(secrets)) fs.writeFileSync(path.join(root, name), body);
    let { files, refused } = await pinOutputs(root, Object.keys(secrets));
    assert.deepEqual(files, []);
    assert.equal(refused.length, 6);
  });

  it('reads one path per line and only from line starts', () => {
    assert.deepEqual(declaredOutputs('Say `OUTPUT_FILE: x`.\nOUTPUT_FILE: ./tmp/a b.md\nOUTPUT_FILE: `tmp/c.md`\nOUTPUT_FILE: tmp/c.md'), [
      'tmp/a b.md',
      'tmp/c.md',
    ]);
  });

  it('refuses links, folders, paths out of the worktree and files with secrets', async () => {
    let outside = path.join(root, '..', `${path.basename(root)}-outside`);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'x.md'), 'x');
    fs.symlinkSync(outside, path.join(root, 'linked'));
    fs.symlinkSync(path.join(outside, 'x.md'), path.join(root, 'link.md'));
    fs.linkSync(path.join(outside, 'x.md'), path.join(root, 'hard.md'));
    fs.writeFileSync(path.join(root, '.env'), 'A=1');
    fs.writeFileSync(path.join(root, 'tmp/key.txt'), `key ghp_${'a1B2'.repeat(9)}`);
    fs.writeFileSync(path.join(root, 'tmp/ok.md'), 'see http://localhost:1234 in /Users/someone/notes');
    let { files, refused } = await pinOutputs(root, [
      'tmp/ok.md', '/etc/hosts', '../x', 'tmp/../../x', 'linked/x.md', 'link.md', 'hard.md', 'tmp', '.git/config',
      '.env', 'tmp/key.txt', 'tmp/none.md',
    ]);
    fs.rmSync(outside, {
      recursive: true,
    });
    assert.deepEqual(files.map(file => file.path), ['tmp/ok.md']);
    assert.deepEqual(refused.map(file => file.reason), [
      'is not a plain path inside the worktree',
      'is not a plain path inside the worktree',
      'is not a plain path inside the worktree',
      'is reached through a link',
      'is reached through a link',
      'is a hard link',
      'is not a file',
      'is a hidden file or in a hidden folder',
      'has the name of a secret file',
      'contains a secret (access key)',
      'is missing',
    ]);
  });
});
