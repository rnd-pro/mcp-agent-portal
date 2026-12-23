import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { declaredOutputs, pinOutputs } from '../../src/node/workflow-card-outputs.js';
import { closeBoards, HUMAN, openBoard } from './fixtures/card-ordering-board.js';
import { initAuditRepository } from './support/audit-repository.js';

const REPORT = 'tmp/report.md';
const DECLARED = `The report is written.\nOUTPUT_FILE: ${REPORT}\nWORKFLOW_RESULT: completed`;

// The whole path of one card with real Git worktrees: execute, audit, commit decision, close.
describe('output files of a card', () => {
  let harness;
  let repo;

  beforeEach(() => {
    harness = openBoard();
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

  function addCard(id, parentCardId = null) {
    harness.readyCard(id, {
      projectId: 'shop',
      columnId: 'in-progress',
      assignedAgent: 'backend-engineer',
      parentCardId,
    });
  }

  async function execute(id, answer, files) {
    addCard(id);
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

  async function passAndClose(id) {
    let [taskId] = harness.runOf(id).taskIds;
    let drive = () => harness.service.reconcileWorkflowRuntimeTasks({
      boardId: harness.board.id,
    }, new Map([[taskId, {
      id: taskId,
      status: 'completed',
      events: [
        {
          text: 'Read everything.\nCOMPLETION_PROOF: PASS',
        },
      ],
    }]]), {
      drive: true,
    });
    await drive();
    let decided = await harness.service.commitCardForCard({
      cardId: id,
      decision: 'no_commit',
      reason: 'The result is a report.',
    }, HUMAN);
    assert.equal(decided.ok, true, JSON.stringify(decided));
    await drive();
    assert.equal(harness.card(id).columnId, 'done');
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

  it('lets the cards of the same task read the kept files, and no other card', async () => {
    harness.readyCard('top', {
      columnId: 'backlog',
    });
    await execute('a', DECLARED, {
      [REPORT]: 'findings\n',
    });
    harness.patchCard('a', {
      parentCardId: 'top',
    });
    await startAudit('a');
    await passAndClose('a');
    let { dir } = harness.card('a').metadata.outputs;

    addCard('b', 'top');
    await harness.service.orchestrateWorkItem({
      cardId: 'b',
      force: true,
    });
    assert.deepEqual(harness.pool.calls.at(-1).read_dirs, [dir]);
    assert.ok(lastPrompt().includes(`- a: ${path.join(dir, REPORT)}`));

    addCard('stranger');
    await harness.service.orchestrateWorkItem({
      cardId: 'stranger',
      force: true,
    });
    assert.equal(harness.pool.calls.at(-1).read_dirs, undefined);
    assert.equal(lastPrompt().includes(dir), false);
  });

  it('keeps the worktree when a declared file changed after the audit started', async () => {
    let root = await execute('a', DECLARED, {
      [REPORT]: 'findings\n',
    });
    await startAudit('a');
    write(root, REPORT, 'other findings\n');
    await passAndClose('a');
    assertWorktreeKept('a', root, /tmp\/report\.md changed after the audit started/);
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

  it('keeps the worktree when the answer names an ignored file it did not declare', async () => {
    let root = await execute('a', `The findings are in \`${REPORT}:12\`.\nWORKFLOW_RESULT: completed`, {
      [REPORT]: 'findings\n',
    });
    await startAudit('a');
    await passAndClose('a');
    assertWorktreeKept('a', root, /without an OUTPUT_FILE line: tmp\/report\.md/);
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
      'is Git data',
      'has the name of a secret file',
      'contains an access key',
      'is missing',
    ]);
  });
});
