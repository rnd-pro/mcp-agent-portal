import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { callerRoute, createAgentScope, normalizeAgentScope } from '../../src/node/google-workspace/agent-scope.js';
import { resolveTaskScope } from '../../src/node/google-workspace/task-scope.js';
import { resolveVerifiedBinding } from '../../src/node/server/agent-identity-resolver.js';
import { prepareDelegationContext } from '../../src/node/team-memory/delegation-context.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { TaskSecretStore } from '../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { accessOfTaskScope, consultationScope, googleShellRefusal, taskScopeOf } from '../../packages/agent-pool-mcp/src/runner/agent-access.js';

const TRACKER = 'tracker-sheet-0000000001';
const TEAM_FOLDER = 'team-memory-folder-0001';
const CORE_DOC = 'core-context-doc-000001';
const TASK_DOC = 'task-brief-doc-00000001';
const OTHER_DOC = 'private-notes-doc-000001';

const PARENTS = {
  [CORE_DOC]: [TEAM_FOLDER],
  [TASK_DOC]: ['someone-else-folder-0001'],
  [OTHER_DOC]: ['someone-else-folder-0001'],
};

const AGENT_SCOPE = {
  enabled: true,
  allow: {
    folders: [TEAM_FOLDER],
  },
  roles: {
    'backend-engineer': {
      write: ['docs'],
    },
  },
};

const CONFIG = {
  plugins: {
    'google-workspace': {
      agentScope: AGENT_SCOPE,
    },
    'tracker-queue': {
      source: {
        spreadsheetId: TRACKER,
      },
    },
  },
};

const WORK_ITEM = {
  id: 'card-1',
  title: 'Update the brief',
  body: `Brief: https://docs.google.com/document/d/${TASK_DOC}/edit and the tracker https://docs.google.com/spreadsheets/d/${TRACKER}/edit`,
  linkedFiles: [
    TASK_DOC,
    TRACKER,
  ],
  acceptance: ['The brief names the plans'],
};

function hubScope() {
  return createAgentScope({
    scope: normalizeAgentScope(AGENT_SCOPE, {
      trackerIds: [TRACKER],
    }),
    parentsOf: async id => PARENTS[id] ?? [],
    revisionOf: async () => '1',
  });
}

function read(documentId) {
  return {
    product: 'docs',
    tool: 'read_doc',
    args: {
      documentId,
    },
    readOnly: true,
  };
}

function write(documentId) {
  return {
    product: 'docs',
    tool: 'update_doc',
    args: {
      documentId,
    },
    readOnly: false,
  };
}

describe('one resolved scope per task', () => {
  let tmpDir;
  let store;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-scope-'));
    store = new TaskSecretStore({
      dir: tmpDir,
      now: () => 1000,
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('resolves role, project and task files once, never the denied tracker, and no write for a read-only run', () => {
    let scope = resolveTaskScope({
      config: CONFIG,
      role: 'backend-engineer',
      stage: 'execute',
      projectId: 'demo',
      workItem: WORK_ITEM,
    });
    assert.equal(scope.schema, 'task-scope/v1');
    assert.equal(scope.enforced, true);
    assert.deepEqual(scope.taskFiles, [TASK_DOC]);
    assert.deepEqual(scope.allow.folders, [TEAM_FOLDER, TASK_DOC]);
    assert.deepEqual(scope.deny, [TRACKER]);
    assert.deepEqual(scope.write, ['docs']);
    assert.equal(resolveTaskScope({
      config: CONFIG,
      role: 'backend-engineer',
      stage: 'execute',
      projectId: 'demo',
      workItem: WORK_ITEM,
    }).fingerprint, scope.fingerprint);
    let audit = resolveTaskScope({
      config: CONFIG,
      role: 'backend-engineer',
      stage: 'audit',
      workItem: WORK_ITEM,
      readOnly: true,
    });
    assert.deepEqual(audit.write, []);
    assert.notEqual(audit.fingerprint, scope.fingerprint);
  });

  it('carries the work item consultation settings as the task layer of its consultation modes', () => {
    let plain = resolveTaskScope({
      config: CONFIG,
      workItem: WORK_ITEM,
    });
    assert.equal(plain.consultation, null);
    let narrowed = resolveTaskScope({
      config: CONFIG,
      workItem: {
        ...WORK_ITEM,
        consultation: {
          mode: 'investigative',
          resources: [
            'git',
            'shell',
          ],
        },
      },
    });
    assert.deepEqual(narrowed.consultation, {
      mode: 'investigative',
      resources: ['git'],
    });
    assert.notEqual(narrowed.fingerprint, plain.fingerprint);
  });

  it('hands the same scope to the preparation access check, the run guard and the delegate arguments', async () => {
    let sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let checkedRoutes = [];
    let memory = {
      open: () => ({
        catalog: async () => new Map([['contexts/global/core.md', CORE_DOC]]),
        paths: async () => ['contexts/global/core.md'],
        metadataCatalog: async () => [],
        documentByPath: async () => ({
          text: 'Core.',
          revision: '1',
          link: 'link',
        }),
        resolveAgent: async () => ({
          prompt: 'You are the backend engineer.',
          skills: [],
          linked: [],
          named: [],
        }),
        used: () => ({
          'contexts/global/core.md': {
            id: CORE_DOC,
            revision: '1',
          },
        }),
        stats: () => ({
          revisionChecks: 0,
          exports: 0,
          cacheHits: 0,
          bytes: 0,
        }),
      }),
    };
    let args = {
      agent_slug: 'backend-engineer',
      stage: 'execute',
      prompt: 'Update the brief',
      work_item: WORK_ITEM,
    };
    let { preparation } = await prepareDelegationContext(sg, args, {
      contextChatId: null,
      contextChat: null,
      projectId: 'demo',
      source: 'workflow-board',
      teamMemory: memory,
      workspace: {
        permissions: {
          agents: {
            docs: 'write',
            drive: 'read',
            sheets: 'read',
          },
        },
        agentScope: hubScope(),
        routeAccess: async (route) => {
          checkedRoutes.push(route);
          return {
            docsRead: true,
            documents: [],
          };
        },
      },
      config: CONFIG,
    });
    assert.equal(args.access_scope.fingerprint, preparation.scope.fingerprint);
    assert.equal(checkedRoutes[0].fingerprint, args.access_scope.fingerprint);
    assert.deepEqual(args.access_scope.taskFiles, [TASK_DOC]);
    assert.deepEqual(accessOfTaskScope(taskScopeOf(args.access_scope), {
      enforced: false,
      deniedIds: [],
    }), {
      enforced: true,
      deniedIds: [TRACKER],
      working: true,
    });
    sg.flush();
  });

  it('checks the hub calls of the run, its native sub-agents and its consultation against that scope', async () => {
    let scope = resolveTaskScope({
      config: CONFIG,
      role: 'backend-engineer',
      stage: 'execute',
      projectId: 'demo',
      workItem: WORK_ITEM,
    });
    let hub = hubScope();
    // Agent Pool binds the scope to the run's per-task secret; native sub-agents use the run's hub connection.
    let { secret } = store.mint({
      taskId: 'task-1',
      serverAssignedSlug: 'backend-engineer',
      scope,
    });
    let binding = resolveVerifiedBinding(secret, {
      store,
    });
    let route = callerRoute({
      verifiedSlug: binding.slug,
      verifiedTaskId: binding.taskId,
      verifiedScope: binding.scope,
    });
    assert.equal(route.fingerprint, scope.fingerprint);
    assert.equal(route.taskId, 'task-1');
    assert.equal(await hub.authorize(read(CORE_DOC), route), null, 'Team Memory under the allowed folder');
    assert.equal(await hub.authorize(read(TASK_DOC), route), null, 'the file the task links to');
    assert.equal((await hub.authorize(read(OTHER_DOC), route)).reason, 'outside_scope');
    assert.equal((await hub.authorize(read(TRACKER), route)).reason, 'file_denied');
    assert.equal(await hub.authorize(write(TASK_DOC), route), null, 'the role write grant');

    // A consultation of the task: Agent Pool mints its secret with the initiator's scope, read-only.
    let peer = consultationScope(taskScopeOf(scope), 'peer-reviewer');
    let consult = store.mint({
      taskId: 'consult-1',
      serverAssignedSlug: 'peer-reviewer',
      scope: peer,
    });
    let consultBinding = resolveVerifiedBinding(consult.secret, {
      store,
    });
    let consultRoute = callerRoute({
      verifiedSlug: consultBinding.slug,
      verifiedTaskId: consultBinding.taskId,
      verifiedScope: consultBinding.scope,
    });
    assert.equal(consultRoute.parentFingerprint, scope.fingerprint);
    assert.equal(consultRoute.stage, 'consult');
    assert.equal(await hub.authorize(read(CORE_DOC), consultRoute), null, 'a consultant reads Team Memory');
    assert.equal(await hub.authorize(read(TASK_DOC), consultRoute), null);
    assert.equal((await hub.authorize(write(TASK_DOC), consultRoute)).reason, 'write_not_granted');
    assert.equal((await hub.authorize(read(TRACKER), consultRoute)).reason, 'file_denied');
  });

  it('keeps a deny added to the setting after intake', async () => {
    let scope = resolveTaskScope({
      config: CONFIG,
      role: 'backend-engineer',
      workItem: WORK_ITEM,
    });
    let hub = createAgentScope({
      scope: normalizeAgentScope({
        ...AGENT_SCOPE,
        deny: {
          files: [TASK_DOC],
        },
      }, {
        trackerIds: [TRACKER],
      }),
      parentsOf: async id => PARENTS[id] ?? [],
      revisionOf: async () => '1',
    });
    let route = callerRoute({
      verifiedSlug: 'backend-engineer',
      verifiedTaskId: 'task-2',
      verifiedScope: scope,
    });
    assert.equal((await hub.authorize(read(TASK_DOC), route)).reason, 'file_denied');
    let access = accessOfTaskScope(taskScopeOf(scope), {
      enforced: true,
      deniedIds: [TASK_DOC],
    });
    assert.match(googleShellRefusal(`cat notes-${TASK_DOC}.txt`, access), /names task-brief/);
    assert.match(googleShellRefusal(`echo ${TRACKER}`, access), /names tracker-sheet/);
  });
});
