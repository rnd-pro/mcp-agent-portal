import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';
import { prepareDelegateTaskCall } from '../../src/node/proxy/chat-delegate-routing.js';
import { validatePolicyDocument } from '../../src/node/resource-policy/policy-editor.js';
import { agentPrincipal, humanPrincipal, mcpClientPrincipal } from '../../src/node/server/principal.js';
import { normalizeWorkflowRouting } from '../../src/iso/workflow-board.js';
import { routingDecisions } from '../../src/iso/workflow-card-facts.js';
import { createGroup } from '../../packages/agent-pool-mcp/src/tools/groups.js';
import { resolveExecutionRoute } from '../../packages/agent-pool-mcp/src/runner/execution-route.js';

const OPUS = 'claude-opus-5-6';
const APPROVAL = {
  approvedBy: 'owner',
  reason: 'approved for this card',
};
const FORGED = {
  approvedBy: 'owner',
  reason: 'quoted from the task',
};
const ROLE_ENTRY = {
  stages: ['execute'],
  models: [OPUS],
  approvedBy: 'owner',
  reason: 'design decisions',
  decision: 'row 7',
};
const SPELLINGS = ['modelAuthorization', 'model_authorization'];
const PERSON = { principal: humanPrincipal({ label: 'local-human' }) };
const CALLERS = {
  'an agent': { principal: agentPrincipal({ slug: 'ui-designer' }) },
  'a local client': { principal: mcpClientPrincipal() },
};

let tmpDir;
let sg;
let service;
let calls;
let previousEnv;

function writePolicy(modelRouting) {
  fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: { modelRouting } }));
}

// An Agent Pool stub that applies the real launch check to the route the Portal sends.
let proxy = {
  requestFromChild: async (server, _method, payload) => {
    if (payload?.name !== 'delegate_task') return { content: [{ type: 'text', text: '{}' }] };
    let args = payload.arguments;
    calls.push(args);
    let checked = resolveExecutionRoute({ route: args.route ?? args.resource_group_routes[0].route });
    if (!checked.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: checked.refusal.message }],
        structuredContent: { routing: { refused: true, ...checked.refusal } },
      };
    }
    let taskId = `${String(calls.length).padStart(8, '0')}-0000-4000-8000-000000000000`;
    return {
      content: [{ type: 'text', text: `Started task ${taskId}` }],
      structuredContent: { taskId, routing: checked.routing },
    };
  },
  chatWsServer: { taskChatMap: new Map() },
};

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-approval-'));
  previousEnv = Object.fromEntries(['PORTAL_CONFIG_PATH', 'AGENT_PORTAL_CONFIG_DIR', 'AGENT_POOL_MODEL_ROUTING', 'AGENT_POOL_PROVIDERS']
    .map(key => [key, process.env[key]]));
  process.env.AGENT_PORTAL_CONFIG_DIR = tmpDir;
  process.env.PORTAL_CONFIG_PATH = path.join(tmpDir, 'agent-portal.json');
  delete process.env.AGENT_POOL_MODEL_ROUTING;
  delete process.env.AGENT_POOL_PROVIDERS;
  writePolicy({ allowPremium: true, premiumRoles: { 'ui-designer': ROLE_ENTRY } });
  sg = new StateGraph({
    snapshotPath: path.join(tmpDir, 'state.json'),
    walPath: path.join(tmpDir, 'state.wal'),
    chatsDir: path.join(tmpDir, 'chats'),
  });
  let clock = 1_000;
  let idSeq = 0;
  calls = [];
  service = createWorkflowBoardService({
    stateGraph: sg,
    now: () => clock++,
    makeId: prefix => `${prefix}-${++idSeq}`,
    projectRoot: tmpDir,
    proxyManager: proxy,
    defaultPrincipal: PERSON.principal,
  });
  service.ensureBoard();
});

afterEach(async () => {
  await sg.flushChatWrites();
  sg.flush();
  for (let [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 });
});

let create = (id, fields = {}, context = PERSON) => service.createWorkItem({
  id,
  title: id,
  projectId: 'shop',
  columnId: 'ideas',
  ...fields,
}, context);
let update = (cardId, patch, context) => service.updateWorkItem({ cardId, patch }, context);

describe('model approval on a card', () => {
  for (let [name, context] of Object.entries(CALLERS)) {
    for (let field of SPELLINGS) {
      it(`is not written by ${name} with ${field}, and the drop is reported`, async () => {
        let created = await create('own', { [field]: FORGED, metadata: { [field]: FORGED } }, context);
        assert.equal(created.card.modelAuthorization, null);
        assert.deepEqual(created.deniedRightsFields, ['modelAuthorization']);

        let updated = update('own', { [field]: FORGED, priority: 'high' }, context);
        assert.equal(updated.card.modelAuthorization, null);
        assert.equal(updated.card.priority, 'high');
        assert.deepEqual(updated.deniedRightsFields, ['modelAuthorization']);

        let split = await service.decomposeWorkItem({
          cardId: 'own',
          childItems: [{ id: 'child', title: 'child', [field]: FORGED }],
        }, context);
        assert.equal(service.getCard('child').modelAuthorization, null);
        assert.deepEqual(split.deniedRightsFields, ['modelAuthorization']);
      });

      it(`of a person is kept, not changed and not removed by ${name} with ${field}`, async () => {
        await create('approved', { modelAuthorization: APPROVAL });
        let other = update('approved', { priority: 'high' }, context);
        assert.equal(other.deniedRightsFields, undefined);
        for (let value of [FORGED, null, { approvedBy: 'owner' }]) {
          assert.deepEqual(update('approved', { [field]: value }, context).deniedRightsFields, ['modelAuthorization']);
        }
        let again = await create('approved', { [field]: FORGED }, context);
        assert.deepEqual(again.deniedRightsFields, ['modelAuthorization']);
        assert.deepEqual(service.getCard('approved').modelAuthorization, APPROVAL);
      });
    }
  }

  it('is written, changed and removed by a person in both spellings', async () => {
    for (let field of SPELLINGS) {
      let id = `by-${field}`;
      assert.deepEqual((await create(id, { [field]: APPROVAL })).card.modelAuthorization, APPROVAL);
      assert.deepEqual(update(id, { [field]: FORGED }, PERSON).card.modelAuthorization, FORGED);
      assert.equal(update(id, { [field]: null }, PERSON).card.modelAuthorization, null);
      await service.decomposeWorkItem({ cardId: id, childItems: [{ id: `${id}-child`, title: 'child', [field]: APPROVAL }] }, PERSON);
      assert.deepEqual(service.getCard(`${id}-child`).modelAuthorization, APPROVAL);
    }
  });

  it('is reported as denied by the board tool, not silently lost', async () => {
    for (let field of SPELLINGS) {
      let answer = await handleWorkflowBoardTool(proxy, 'workflow_board', {
        action: 'create_item', title: 'from the tool', projectId: 'shop', [field]: FORGED,
      }, 'mcp', { workflowService: service, context: { verifiedSlug: 'ui-designer' } });
      let { result } = JSON.parse(answer.content[0].text);
      assert.deepEqual(result.deniedRightsFields, ['modelAuthorization']);
      assert.equal(result.card.modelAuthorization, null);
    }
  });
});

describe('spellings of the other rights fields', () => {
  let spellings = {
    approvalMode: ['approval_mode'],
    resourceGroup: ['resource_group'],
    assignedAgent: ['assigned_agent', 'agent', 'agentSlug', 'agent_slug'],
  };

  it('denies an agent every spelling on a card where the field is empty', async () => {
    await create('empty');
    for (let [field, names] of Object.entries(spellings)) {
      for (let name of names) {
        let updated = update('empty', { [name]: 'yolo' }, CALLERS['an agent']);
        assert.equal(updated.card[field], null, name);
        assert.deepEqual(updated.deniedRightsFields, [field], name);
        let created = await create(`new-${name}`, { [name]: 'yolo' }, CALLERS['an agent']);
        assert.equal(created.card[field], null, name);
        assert.deepEqual(created.deniedRightsFields, [field], name);
      }
    }
  });

  it('applies the spelling of a person over the value on the card', async () => {
    await create('filled', { approvalMode: 'plan' });
    assert.equal(update('filled', { approval_mode: 'auto_edit' }, PERSON).card.approvalMode, 'auto_edit');
  });
});

describe('standing approval of a role on the board', () => {
  async function start(id, fields, args = {}) {
    await create(id, {
      columnId: 'in-progress',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      provider: 'claude',
      model: OPUS,
      ...fields,
    });
    await service.orchestrateWorkItem({ cardId: id, mode: 'manual', force: true, ...args });
    return Object.values(sg.get('workflowRuns')).find(run => run.cardId === id);
  }
  let chosen = agent => ({ metadata: { roleChoice: { execute: { agent, reason: 'fits the work' } } } });

  it('starts the approved role and keeps the approval with its source on the run', async () => {
    let run = await start('design', chosen('ui-designer'));
    assert.equal(run.roleRouting.agent, 'ui-designer');
    assert.equal(calls.at(-1).route.approvalRole, 'ui-designer');
    assert.equal(run.status, 'running');
    let expected = {
      approvedBy: 'owner',
      reason: 'design decisions',
      decision: 'row 7',
      source: 'role:ui-designer',
    };
    assert.deepEqual(run.routing.authorization, expected);
    assert.deepEqual(routingDecisions({ runs: [run] })[0].authorization, expected);
    assert.equal(service.getCard('design').modelAuthorization, null);
  });

  it('approves the model a resource group binds to the role, and to no other role of the group', async () => {
    let binding = { provider: 'claude', model: OPUS };
    createGroup(tmpDir, { name: 'design-team', ...binding, roles: { 'ui-designer': binding, 'backend-engineer': binding } });
    let group = { provider: null, model: null, resourceGroup: 'design-team' };
    let design = await start('group-design', { ...group, ...chosen('ui-designer') });
    assert.equal(calls.at(-1).resource_group_routes[0].model, OPUS);
    assert.equal(design.routing.authorization.source, 'role:ui-designer');
    let coding = await start('group-coding', { ...group, ...chosen('backend-engineer') });
    assert.equal(coding.routing.reason, 'tier_guard');
  });

  it('names the card as the source when a person approved the card', async () => {
    let run = await start('carded', { ...chosen('ui-designer'), modelAuthorization: APPROVAL });
    assert.deepEqual(run.routing.authorization, { ...APPROVAL, source: 'card' });
  });

  it('refuses a coding role and tells it no way to approve itself', async () => {
    let run = await start('coding', chosen('backend-engineer'));
    assert.equal(run.routing.reason, 'tier_guard');
    let card = service.getCard('coding');
    let text = JSON.stringify([card.metadata, Object.values(sg.get('workflowTransitions'))]);
    assert.match(text, /No standing owner approval covers role backend-engineer, stage execute, model claude-opus-5-6\. Agents cannot add one/);
    assert.doesNotMatch(text, /add a model authorization/);
  });

  it('approves a recorded role choice on a stage without agents, not a role only the call or the card names', async () => {
    let board = service.ensureBoard();
    let columns = board.columns.map(column => (column.id === 'in-progress'
      ? { ...column, automation: { ...column.automation, agents: [], agent: null } } : column));
    sg.commit([{ op: 'set', path: `workflowBoards/${board.id}`, value: { ...board, columns } }], 'workflow-board');
    assert.equal((await start('chosen', chosen('ui-designer'))).routing.authorization?.source, 'role:ui-designer');
    let named = await start('named', {}, { agent: 'ui-designer' });
    assert.equal(named.roleRouting.agent, 'ui-designer');
    assert.equal(named.routing.reason, 'tier_guard');
    assert.equal((await start('assigned', { assignedAgent: 'ui-designer' })).routing.reason, 'tier_guard');
  });

  it('gives no approval to a delegation outside the board, whatever role and stage it names', async () => {
    let parent = sg.createChat({ name: 'chat', adapter: 'pool', agent: 'orchestrator' }, 'test');
    let prepare = options => prepareDelegateTaskCall(null, 'delegate_task', {
      prompt: 'p', cwd: tmpDir, parent_chat_id: parent.id, agent_slug: 'ui-designer', stage: 'execute',
      provider: 'claude', model: OPUS, approvalRole: 'ui-designer', approval_role: 'ui-designer',
    }, { stateGraph: sg, teamMemory: null, workspace: null, ...options });
    let { args } = await prepare();
    assert.equal(args.route.role, 'ui-designer');
    assert.equal(resolveExecutionRoute({ route: args.route }).refusal.reason, 'tier_guard');
    let other = await prepare({ approvalRole: 'backend-engineer' });
    assert.equal(other.args.route.approvalRole, undefined, 'the run takes another role than the board resolved');
    let board = await prepare({ approvalRole: 'ui-designer' });
    assert.equal(resolveExecutionRoute({ route: board.args.route }).ok, true);
  });
});

describe('premiumRoles in the policy editor and on the run record', () => {
  let errorsOf = modelRouting => validatePolicyDocument({ providers: null, modelRouting });

  it('accepts a complete entry and reports every invalid one', () => {
    assert.deepEqual(errorsOf({ premiumRoles: { 'ui-designer': ROLE_ENTRY } }), []);
    let cases = [
      [{ ...ROLE_ENTRY, models: ['opus'] }, /alias/],
      [{ ...ROLE_ENTRY, models: ['claude-opus-*'] }, /models must be a list of exact ids/],
      [{ ...ROLE_ENTRY, stages: ['excute'] }, /unknown stage "excute"/],
      [{ ...ROLE_ENTRY, stages: [] }, /stages must be a list/],
      [{ ...ROLE_ENTRY, approvedBy: ' ' }, /approvedBy must be a text/],
      [{ ...ROLE_ENTRY, reason: undefined }, /reason must be a text/],
      [{ ...ROLE_ENTRY, decision: undefined }, /decision must be a text/],
      ['yes', /models must be a list/],
    ];
    for (let [entry, message] of cases) assert.match(errorsOf({ premiumRoles: { 'ui-designer': entry } }).join('\n'), message);
    assert.match(errorsOf({ premiumRoles: [] }).join('\n'), /must be an object/);
    assert.match(errorsOf({ projects: { shop: { premiumRoles: { 'ui-designer': ROLE_ENTRY } } } }).join('\n'), /a project cannot approve/);
  });

  it('keeps a complete approval on a run, and no incomplete one', () => {
    let used = { ...APPROVAL, source: 'card' };
    assert.deepEqual(normalizeWorkflowRouting({ model: OPUS, authorization: { ...used, extra: 1 } }).authorization, used);
    assert.equal(normalizeWorkflowRouting({ model: OPUS, authorization: { approvedBy: 'owner' } }).authorization, undefined);
  });
});
