import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import {
  createDocResultDelivery,
  createWorkspaceDocResultDelivery,
  deliveryMarker,
  docsRefusal,
  documentText,
} from '../../src/node/google-workspace/doc-result-delivery.js';

const DOC = 'doc-result-fixture';

function refusal(reason, message = reason) {
  let error = new Error(message);
  error.reason = reason;
  return error;
}

// A fake Docs tool: a revision that grows with every write, the body text, the writes it took, and a write
// refused (as Google does) unless the Doc is at the required revision.
function createDoc(revision = 1) {
  let doc = {
    revision,
    text: '\n',
    writes: [],
    reads: 0,
    failWrite: null,
    loseAnswer: false,
    async read(id) {
      assert.equal(id, DOC);
      doc.reads += 1;
      return {
        revision: String(doc.revision),
        text: doc.text,
      };
    },
    async write({ documentId, block, requiredRevision }) {
      if (doc.failWrite) throw doc.failWrite;
      if (requiredRevision !== String(doc.revision)) throw refusal('revision_mismatch', 'The required revision ID does not match the latest revision.');
      doc.writes.push({
        documentId,
        block,
      });
      doc.text += block;
      doc.revision += 1;
      if (doc.loseAnswer) throw new Error('socket hang up');
      return {
        revision: String(doc.revision),
      };
    },
    edit(text) {
      doc.text += text;
      doc.revision += 1;
    },
  };
  return doc;
}

function createJournal() {
  let entries = new Map();
  return {
    entries,
    get: key => entries.get(key) ?? null,
    set: (key, entry) => entries.set(key, entry),
  };
}

function cardWith(resultDocument, inputRevision = 1) {
  return {
    id: 'card-1',
    metadata: {
      resultDocument,
      tracker: {
        revision: inputRevision,
      },
    },
  };
}

function deliveryInput(baseRevision, runId = 'run-1') {
  return {
    card: cardWith({
      documentId: DOC,
      baseRevision,
      inputRevision: 1,
    }),
    run: {
      id: runId,
      inputRevision: 1,
    },
    text: 'Result',
    currentInputRevision: () => 1,
  };
}

function deliveryFor(doc, journal = createJournal()) {
  return createDocResultDelivery({
    read: doc.read,
    write: doc.write,
    journal,
  });
}

describe('revision-guarded result delivery', () => {
  it('records the baseline once per task input revision', async () => {
    let doc = createDoc(7);
    let delivery = createDocResultDelivery({
      read: doc.read,
      write: doc.write,
      journal: createJournal(),
      now: () => 100,
    });
    let first = await delivery.baseline(cardWith({
      documentId: DOC,
    }), 1);
    assert.equal(first.baseRevision, '7');
    assert.equal(first.inputRevision, 1);
    assert.equal(await delivery.baseline(cardWith(first), 1), null);
    doc.revision = 9;
    let amended = await delivery.baseline(cardWith(first), 2);
    assert.equal(amended.baseRevision, '9');
    assert.equal(amended.inputRevision, 2);
  });

  it('appends onto the baseline revision exactly once and reads the write back', async () => {
    let doc = createDoc(3);
    let delivery = deliveryFor(doc);
    let input = deliveryInput('3');
    let delivered = await delivery.deliver(input);
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.revision, '4');
    assert.equal(doc.writes.length, 1);
    assert.equal(doc.writes[0].block, `\n${deliveryMarker('card-1', 'run-1')}\nResult\n`);
    let replay = await delivery.deliver(input);
    assert.equal(replay.status, 'delivered');
    assert.equal(replay.replay, true);
    assert.equal(doc.writes.length, 1);
  });

  it('reports a changed document as a conflict without writing', async () => {
    let doc = createDoc(5);
    let result = await deliveryFor(doc).deliver(deliveryInput('3'));
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, 'document_changed');
    assert.equal(result.currentRevision, '5');
    assert.equal(doc.writes.length, 0);
  });

  it('takes Google\'s refusal of a write onto a revision changed after the read as a conflict', async () => {
    let doc = createDoc(3);
    let write = doc.write;
    doc.write = async (input) => {
      doc.edit('Someone else typed here.\n');
      return write(input);
    };
    let result = await deliveryFor(doc).deliver(deliveryInput('3'));
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, 'document_changed');
    assert.equal(doc.writes.length, 0);
  });

  it('fences a result of an older task input revision, also when it changes during the check', async () => {
    let doc = createDoc(3);
    let delivery = deliveryFor(doc);
    let card = cardWith({
      documentId: DOC,
      baseRevision: '3',
      inputRevision: 1,
    });
    let older = await delivery.deliver({
      card,
      run: {
        id: 'run-old',
        inputRevision: 1,
      },
      text: 'Result',
      currentInputRevision: () => 2,
    });
    assert.equal(older.status, 'stale');
    assert.deepEqual([
      older.runRevision,
      older.cardRevision,
    ], [
      1,
      2,
    ]);

    let cardRevision = 1;
    let racing = createDocResultDelivery({
      read: async (id) => {
        cardRevision = 2;
        return doc.read(id);
      },
      write: doc.write,
      journal: createJournal(),
    });
    let amended = await racing.deliver({
      card,
      run: {
        id: 'run-racing',
        inputRevision: 1,
      },
      text: 'Result',
      currentInputRevision: () => cardRevision,
    });
    assert.equal(amended.status, 'stale');
    assert.equal(doc.writes.length, 0);
  });

  it('does not write twice after a lost answer: the retry finds its marker in the document', async () => {
    let doc = createDoc(3);
    let journal = createJournal();
    let delivery = deliveryFor(doc, journal);
    doc.loseAnswer = true;
    let lost = await delivery.deliver(deliveryInput('3'));
    assert.equal(lost.status, 'failed');
    assert.equal(lost.reason, 'write_uncertain');
    assert.equal(lost.attempted, true);
    doc.loseAnswer = false;
    let retry = await delivery.deliver(deliveryInput('3'));
    assert.equal(retry.status, 'delivered');
    assert.equal(retry.recovered, true);
    assert.equal(retry.revision, '4');
    assert.equal(doc.writes.length, 1);
  });

  it('retries a write that did not land while the document is still at the baseline', async () => {
    let doc = createDoc(3);
    let journal = createJournal();
    let delivery = deliveryFor(doc, journal);
    doc.failWrite = new Error('connection reset');
    let first = await delivery.deliver(deliveryInput('3'));
    assert.equal(first.reason, 'write_uncertain');
    doc.failWrite = null;
    let retry = await delivery.deliver(deliveryInput('3'));
    assert.equal(retry.status, 'delivered');
    assert.equal(retry.recovered, undefined);
    assert.equal(doc.writes.length, 1);
  });

  it('reports a missing document, a missing permission and a held approval as refusals', async () => {
    for (let reason of ['document_missing', 'permission_denied', 'approval_required']) {
      let doc = createDoc(3);
      doc.failWrite = refusal(reason);
      let result = await deliveryFor(doc).deliver(deliveryInput('3'));
      assert.equal(result.status, 'failed', reason);
      assert.equal(result.reason, reason);
      assert.equal(result.attempted, undefined);
    }
    let missing = createDoc(3);
    missing.read = async () => {
      throw refusal('document_missing', 'read_doc: Document not found or unavailable.');
    };
    let result = await deliveryFor(missing).deliver(deliveryInput('3'));
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'document_missing');
    assert.equal(missing.writes.length, 0);
  });

  it('names why no baseline was recorded', async () => {
    let doc = createDoc(3);
    let result = await deliveryFor(doc).deliver({
      ...deliveryInput(null),
      card: cardWith({
        documentId: DOC,
        baseRevision: null,
        inputRevision: 1,
        baselineError: 'read_doc: Document not found or unavailable.',
      }),
    });
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, 'missing_baseline');
    assert.equal(result.error, 'read_doc: Document not found or unavailable.');
    assert.equal(doc.reads, 0);
  });

  it('refuses a document outside the allow list before any read or write', async () => {
    let doc = createDoc(3);
    let checked = [];
    let delivery = createDocResultDelivery({
      read: doc.read,
      write: doc.write,
      journal: createJournal(),
      allows: async (documentId) => {
        checked.push(documentId);
        return {
          ok: false,
          message: `${documentId} is not listed.`,
        };
      },
    });
    let baseline = await delivery.baseline(cardWith({
      documentId: DOC,
    }), 1);
    assert.equal(baseline.baseRevision, null);
    assert.equal(baseline.baselineError, `${DOC} is not listed.`);
    let record = await delivery.deliver(deliveryInput('3'));
    assert.equal(record.status, 'failed');
    assert.equal(record.reason, 'document_not_allowed');
    assert.deepEqual(checked, [
      DOC,
      DOC,
    ]);
    assert.equal(doc.reads, 0);
    assert.equal(doc.writes.length, 0);
  });

  it('flags a write the read-back does not show', async () => {
    let doc = createDoc(3);
    doc.write = async () => ({
      revision: '4',
    });
    let result = await deliveryFor(doc).deliver(deliveryInput('3'));
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, 'readback_mismatch');
    assert.deepEqual(result.readback, {
      advanced: false,
      present: false,
    });
  });
});

describe('Docs adapter for the Workspace integration', () => {
  function fakeWorkspace(calls, answers, extra = {}) {
    return {
      get: name => (name === 'googleWorkspace' ? {
        ...extra,
        client: (consumer, product) => ({
          callTool: async (tool, args) => {
            calls.push({
              consumer,
              product,
              tool,
              args,
            });
            return answers[tool](args);
          },
        }),
      } : null),
    };
  }

  it('reads with read_doc and appends with one insertText at the end guarded by requiredRevisionId', async () => {
    let calls = [];
    let revision = 'rev-a';
    let body = 'Existing\n';
    let delivery = createWorkspaceDocResultDelivery({
      journal: createJournal(),
      config: {
        plugins: {
          'google-workspace': {
            resultDelivery: {
              allow: {
                files: [
                  DOC,
                ],
              },
            },
          },
        },
      },
      services: fakeWorkspace(calls, {
        read_doc: () => ({
          content: {
            revisionId: revision,
            tabs: [
              {
                documentTab: {
                  body: {
                    content: [
                      {
                        paragraph: {
                          elements: [
                            {
                              textRun: {
                                content: body,
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
        }),
        update_doc: (args) => {
          body += args.requests[0].insertText.text;
          revision = 'rev-b';
          return {
            content: {
              writeControl: {
                requiredRevisionId: 'rev-b',
              },
            },
          };
        },
      }),
    });
    let result = await delivery.deliver(deliveryInput('rev-a'));
    assert.equal(result.status, 'delivered');
    assert.equal(result.revision, 'rev-b');
    let update = calls.find(call => call.tool === 'update_doc');
    assert.equal(update.consumer, 'queue');
    assert.equal(update.product, 'docs');
    assert.deepEqual(update.args, {
      documentId: DOC,
      requests: [
        {
          insertText: {
            text: `\n${deliveryMarker('card-1', 'run-1')}\nResult\n`,
            endOfSegmentLocation: {},
          },
        },
      ],
      writeControl: {
        requiredRevisionId: 'rev-a',
      },
    });
    assert.deepEqual(calls.map(call => call.tool), [
      'read_doc',
      'update_doc',
      'read_doc',
    ]);
  });

  it('takes results only for a listed document or one under a listed folder, without a Docs call for any other', async () => {
    let calls = [];
    let parentReads = [];
    let parents = {
      'doc-in-folder': [
        'folder-sub',
      ],
      'folder-sub': [
        'folder-allowed',
      ],
      'doc-elsewhere': [
        'folder-other',
      ],
    };
    let services = fakeWorkspace(calls, {}, {
      parentsOf: async (id) => {
        parentReads.push(id);
        return parents[id] ?? [];
      },
    });
    let delivery = createWorkspaceDocResultDelivery({
      journal: createJournal(),
      services,
      config: {
        plugins: {
          'google-workspace': {
            resultDelivery: {
              allow: {
                files: [
                  'doc-listed',
                ],
                folders: [
                  'folder-allowed',
                ],
              },
            },
          },
        },
      },
    });
    let admit = documentId => delivery.admit(cardWith({
      documentId,
    }));
    assert.deepEqual(await admit('doc-listed'), {
      ok: true,
    });
    assert.deepEqual(parentReads, [], 'a listed document needs no Drive read');
    assert.deepEqual(await admit('doc-in-folder'), {
      ok: true,
    });
    let refused = await admit('doc-elsewhere');
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'document_not_allowed');
    assert.match(refused.message, /neither listed nor under a listed folder/);

    let record = await delivery.deliver({
      ...deliveryInput('3'),
      card: cardWith({
        documentId: 'doc-elsewhere',
        baseRevision: '3',
        inputRevision: 1,
      }),
    });
    assert.equal(record.reason, 'document_not_allowed');

    let unlisted = createWorkspaceDocResultDelivery({
      journal: createJournal(),
      services,
      config: {},
    });
    let none = await unlisted.admit(cardWith({
      documentId: 'doc-listed',
    }));
    assert.equal(none.ok, false);
    assert.match(none.message, /lists none/);
    assert.deepEqual(calls, [], 'no Docs tool was called for a refused document');
  });

  it('maps Docs errors to refusals', () => {
    assert.equal(docsRefusal({
      code: 'tool_error',
      message: 'read_doc: Document not found or unavailable.',
    }), 'document_missing');
    assert.equal(docsRefusal({
      code: 'permission_denied',
      message: 'The queue permission for Google docs (read) does not allow update_doc.',
    }), 'permission_denied');
    assert.equal(docsRefusal({
      code: 'confirmation_required',
      message: 'Google requires a person to confirm update_doc',
    }), 'approval_required');
    assert.equal(docsRefusal({
      code: 'tool_error',
      message: 'update_doc: The required revision ID does not match the latest revision.',
    }), 'revision_mismatch');
    assert.equal(docsRefusal({
      code: 'mcp_error',
      message: 'fetch failed',
    }), null);
  });

  it('joins the text runs of every tab', () => {
    assert.equal(documentText({
      tabs: [
        {
          documentTab: {
            body: {
              content: [
                {
                  paragraph: {
                    elements: [
                      {
                        textRun: {
                          content: 'A\n',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
        {
          documentTab: {
            body: {
              content: [
                {
                  table: {
                    tableRows: [
                      {
                        tableCells: [
                          {
                            content: [
                              {
                                paragraph: {
                                  elements: [
                                    {
                                      textRun: {
                                        content: 'B\n',
                                      },
                                    },
                                  ],
                                },
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      ],
    }), 'A\nB\n');
  });
});

// The autonomous release tail closes a card with a result document only after the result is written onto
// the revision its work started from; a changed document parks it for a person's decision.
describe('release tail delivers the result document', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let doc;
  let service;
  let delegations;

  function createService({ allows } = {}) {
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: path.join(tmpDir, 'checkout'),
      proxyManager: {
        requestFromChild: async () => ({
          delegated: ++delegations,
          content: [
            {
              type: 'text',
              text: 'Started task 00000001-0000-4000-8000-000000000000',
            },
          ],
          structuredContent: {
            taskId: '00000001-0000-4000-8000-000000000000',
          },
        }),
        chatWsServer: {
          taskChatMap: new Map(),
        },
      },
      defaultPrincipal: humanPrincipal({
        transport: {
          channel: 'loopback',
        },
        label: 'local-human',
      }),
      worktreeOps: {
        isGitRepo: async () => false,
        reapOrphanWorktrees: async () => [],
      },
      probeReleaseGate: () => ({
        available: false,
        reason: 'not a git work tree',
      }),
      docResultDelivery: createDocResultDelivery({
        allows,
        read: (...args) => doc.read(...args),
        write: (...args) => doc.write(...args),
        journal: {
          get: key => sg.get(`docResultDeliveries/${key}`) ?? null,
          set: (key, entry) => sg.commit([
            {
              op: 'set',
              path: `docResultDeliveries/${key}`,
              value: entry,
            },
          ], 'test'),
        },
      }),
    });
    service.updateWorkflowBoard({
      mode: 'autonomous',
      automation: {
        publishMode: 'after_audit',
      },
    }, {
      gatedBy: 'board.control',
    });
  }

  function plantAuditedCard(id, baseRevision) {
    let checkout = path.join(tmpDir, 'checkout');
    let env = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    let git = args => execFileSync('git', args, { cwd: checkout, env, encoding: 'utf8' });
    git(['init', '--quiet', '--template=']);
    git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Test fixture']);
    let artifactRevision = git(['rev-parse', 'HEAD']).trim();
    service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: [
        'Done',
      ],
      actor: 'test',
      metadata: {
        deliverable: 'result',
        resultDocument: {
          documentId: DOC,
          baseRevision,
          inputRevision: null,
        },
      },
    });
    service.createOrUpdateCard({
      cardId: id,
      checks: {
        audit: { status: 'passed', signedBy: 'code-reviewer', artifactRevision },
      },
    }, humanPrincipal({
      id: 'code-reviewer',
      label: 'code-reviewer',
    }));
    let card = service.getCard(id);
    let run = (runId, at) => ({
      schema: 'workflow-run/v1',
      id: runId,
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
      cardId: id,
      status: 'completed',
      taskIds: [
        `task-${runId}`,
      ],
      startedAt: at - 50,
      updatedAt: at,
      completedAt: at,
      leaseOwner: 'code-reviewer',
      ...(runId.startsWith('audit-') ? {
        roleRouting: { stage: 'audit', agent: 'code-reviewer' },
        auditRevision: { artifactRevision, scopeRevision: scopeRevision(card) },
      } : {}),
    });
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          columnId: 'quality-audit',
          lifecycle: 'idle',
        },
      },
      {
        op: 'set',
        path: `workflowRuns/work-${id}`,
        value: run(`work-${id}`, 900),
      },
      {
        op: 'set',
        path: `workflowRuns/audit-${id}`,
        value: run(`audit-${id}`, 950),
      },
    ], 'test:plant-audited');
  }

  function drive(id) {
    let task = (runId, text) => [
      `task-${runId}`,
      {
        id: `task-${runId}`,
        status: 'completed',
        events: [
          {
            text,
          },
        ],
      },
    ];
    return service.reconcileWorkflowRuntimeTasks({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
    }, new Map([
      task(`work-${id}`, 'The written result.'),
      task(`audit-${id}`, 'WORKFLOW_RESULT: pass'),
    ]), {
      drive: true,
    });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-result-delivery-'));
    fs.mkdirSync(path.join(tmpDir, 'checkout'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
    delegations = 0;
    doc = createDoc(3);
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('records the document revision the work starts from at the first delegation', async () => {
    createService();
    service.createOrUpdateCard({
      id: 'starting',
      title: 'Card starting',
      body: 'Work item.',
      columnId: 'ready',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: [
        'Done',
      ],
      actor: 'test',
      metadata: {
        resultDocument: {
          documentId: DOC,
        },
      },
    });

    await service.orchestrateWorkItem({
      cardId: 'starting',
      force: true,
    });

    assert.equal(service.getCard('starting').metadata.resultDocument.baseRevision, '3');
  });

  it('refuses the run of a card whose document is outside the allow list and keeps its stage without a Google call', async () => {
    createService({
      allows: async documentId => ({
        ok: false,
        message: `Result document ${documentId} is neither listed nor under a listed folder.`,
      }),
    });
    service.createOrUpdateCard({
      id: 'unlisted',
      title: 'Card unlisted',
      body: 'Work item.',
      columnId: 'ready',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: [
        'Done',
      ],
      actor: 'test',
      metadata: {
        resultDocument: {
          documentId: DOC,
        },
      },
    });

    await service.orchestrateWorkItem({
      cardId: 'unlisted',
      force: true,
    });

    let card = service.getCard('unlisted');
    assert.equal(card.columnId, 'ready');
    assert.equal(card.metadata.orchestratorBlock.cause, 'orchestrator_route_refused');
    assert.match(card.metadata.orchestratorBlock.detail, /did not start: Result document doc-result-fixture is neither listed/);
    assert.match(card.metadata.orchestratorBlock.detail, /Nothing was read from or written to that document/);
    assert.equal(card.recoveryFlags.includes('needs_audit'), false);
    assert.equal(delegations, 0, 'no run started');
    assert.equal(doc.reads, 0);
    assert.equal(doc.writes.length, 0);
    let run = Object.values(sg.get('workflowRuns') || {}).find(item => item.cardId === 'unlisted');
    assert.equal(run.status, 'failed');
    assert.equal(run.routing.reason, 'document_not_allowed');
  });

  // The audit PASS closes nothing by itself: the orchestrator records its decision and the close delivers.
  async function driveAndDecide(cardId) {
    await drive(cardId);
    assert.equal(service.getCard(cardId).columnId, 'quality-audit');
    assert.equal(doc.writes.length, 0, 'nothing is delivered before the decision');
    let decided = await service.commitCardForCard({
      cardId,
      decision: 'no_commit',
      reason: 'The result is the document.',
    });
    assert.equal(decided.ok, true, decided.reason);
    await drive(cardId);
  }

  it('writes the work result onto the baseline and closes the card', async () => {
    createService();
    plantAuditedCard('delivered', '3');

    await driveAndDecide('delivered');

    let card = service.getCard('delivered');
    assert.equal(card.columnId, 'done');
    assert.deepEqual(doc.writes, [
      {
        documentId: DOC,
        block: `\n${deliveryMarker('delivered', 'work-delivered')}\nThe written result.\n`,
      },
    ]);
    assert.equal(card.metadata.resultDelivery.status, 'delivered');
    assert.equal(card.metadata.resultDelivery.revision, '4');
  });

  it('returns the card to the orchestrator with the reason when the identity may not write the document', async () => {
    createService();
    plantAuditedCard('refused', '3');
    doc.failWrite = refusal('permission_denied', 'update_doc: The caller does not have permission');

    await driveAndDecide('refused');

    let card = service.getCard('refused');
    assert.equal(card.columnId, 'quality-audit', 'the return moves no card');
    assert.equal(card.metadata.escalation.kind, 'rework');
    assert.equal(card.metadata.orchestratorReturns.cause, 'result_delivery');
    assert.match(card.metadata.escalation.lastEscalation.detail, /may not write the document/);
    assert.equal(card.metadata.resultDelivery.status, 'failed');
    assert.equal(card.metadata.resultDelivery.reason, 'permission_denied');
    assert.equal(doc.writes.length, 0);
  });

  it('returns the card to the orchestrator when the document changed since the work started', async () => {
    createService();
    plantAuditedCard('changed', '2');

    await driveAndDecide('changed');

    let card = service.getCard('changed');
    assert.equal(card.columnId, 'quality-audit');
    assert.equal(card.metadata.escalation.kind, 'rework');
    assert.match(card.metadata.escalation.lastEscalation.detail, /changed since the work started/);
    assert.equal(card.metadata.resultDelivery.status, 'conflict');
    assert.equal(card.metadata.resultDocument.baseRevision, null);
    assert.equal(doc.writes.length, 0);
  });
});
