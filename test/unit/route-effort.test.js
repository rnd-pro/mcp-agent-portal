// The requested effort of a Portal-resolved route: a run without a resource group of its own takes the
// effort the host's active group binds to its stage, and Agent Pool receives it with the route.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { prepareDelegateTaskCall } from '../../src/node/proxy/chat-delegate-routing.js';
import { routeReasoningEffort } from '../../src/node/resource-policy/route-effort.js';

const role = (model, reasoningEffort) => ({ provider: 'codex', model, profiles: [{ provider: 'codex', model, reasoningEffort }] });
const GROUP = {
  provider: 'codex',
  model: 'model-strong',
  profiles: [{ provider: 'codex', model: 'model-strong', reasoningEffort: 'high' }, { provider: 'codex', model: 'model-small', reasoningEffort: 'low' }],
  roles: { orchestrate: role('model-strong', 'high'), execute: role('model-small', 'low'), audit: role('model-strong', 'medium') },
};
const options = { activeGroup: 'team', readGroup: name => (name === 'team' ? GROUP : null) };

describe('routeReasoningEffort', () => {
  it('reads the role of the route stage and names the group as the source', () => {
    assert.deepEqual(routeReasoningEffort({ provider: 'codex', model: 'model-small', stage: 'execute' }, options), {
      reasoningEffort: 'low',
      reasoningEffortSource: 'group team',
    });
    assert.equal(routeReasoningEffort({ provider: 'codex', model: 'model-strong', stage: 'audit' }, options).reasoningEffort, 'medium');
  });

  it('uses the group profiles for a stage without a role of its own', () => {
    assert.equal(routeReasoningEffort({ provider: 'codex', model: 'model-small', stage: 'publish' }, options).reasoningEffort, 'low');
  });

  it('binds nothing to another model, another provider, a refused route or without an active group', () => {
    assert.equal(routeReasoningEffort({ provider: 'codex', model: 'model-strong', stage: 'execute' }, options), null);
    assert.equal(routeReasoningEffort({ provider: 'opencode', model: 'model-small', stage: 'execute' }, options), null);
    assert.equal(routeReasoningEffort({ provider: 'codex', model: 'model-small', stage: 'execute', refused: true }, options), null);
    assert.equal(routeReasoningEffort({ provider: 'codex', model: 'model-small', stage: 'execute' }, { ...options, activeGroup: null }), null);
    assert.equal(routeReasoningEffort({ provider: 'codex', model: 'model-small', stage: 'execute' }, { ...options, activeGroup: 'gone' }), null);
  });
});

describe('a delegation without a resource group', () => {
  const KEYS = ['PORTAL_CONFIG_PATH', 'AGENT_PORTAL_CONFIG_DIR', 'AGENT_POOL_MODEL_ROUTING', 'AGENT_POOL_PROVIDERS'];
  let previous = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
  let dir;
  let sg;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-effort-'));
    let model = 'claude-haiku-5-5';
    process.env.PORTAL_CONFIG_PATH = path.join(dir, 'agent-portal.json');
    process.env.AGENT_PORTAL_CONFIG_DIR = dir;
    delete process.env.AGENT_POOL_MODEL_ROUTING;
    delete process.env.AGENT_POOL_PROVIDERS;
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: { activeResourceGroup: 'team' } }));
    fs.writeFileSync(path.join(dir, 'resource-groups.json'), JSON.stringify({
      team: { provider: 'claude', model, profiles: [{ provider: 'claude', model, reasoningEffort: 'medium' }] },
    }));
    sg = new StateGraph({
      snapshotPath: path.join(dir, 'state.json'),
      walPath: path.join(dir, 'state.wal'),
      chatsDir: path.join(dir, 'chats'),
    });
  });

  after(() => {
    for (let [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const prepare = extra => prepareDelegateTaskCall(null, 'delegate_task', {
    prompt: 'x',
    stage: 'execute',
    provider: 'claude',
    model: 'claude-haiku-5-5',
    cwd: dir,
    ...extra,
  }, { stateGraph: sg, teamMemory: null, workspace: null });

  it('carries the effort of the active group on the route', async () => {
    let { args } = await prepare();
    assert.equal(args.route.refused ?? false, false, args.route.message);
    assert.equal(args.route.reasoningEffort, 'medium');
    assert.equal(args.route.reasoningEffortSource, 'group team');
  });

  it('lets the group decide when the chat holds the unset effort value', async () => {
    let chat = sg.createChat({ name: 'orchestrator', adapter: 'pool', agent: 'orchestrator' }, 'test');
    sg.set(`chats/${chat.id}`, { ...sg.getChat(chat.id), reasoningEffort: 'default' }, 'test');
    let { args } = await prepare({ chatId: chat.id, reasoningEffort: 'default' });
    assert.equal(args.reasoningEffort, undefined);
    assert.equal(args.route.reasoningEffort, 'medium');
    assert.equal(args.route.reasoningEffortSource, 'group team');
  });

  it('leaves the route alone when the task names its own effort', async () => {
    let { args } = await prepare({ reasoningEffort: 'low' });
    assert.equal(args.reasoningEffort, 'low');
    assert.equal(args.route.reasoningEffort, undefined);
  });
});
