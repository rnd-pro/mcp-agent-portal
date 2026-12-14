#!/usr/bin/env node
// Capability grant demo on a synthetic profile: task intake under explicit role grants -> MCP hub -> host
// queue -> artifact and trace, denials before dispatch, and approval and reassignment requests that no task can
// decide for itself (capability-grant-demo-requests.js). No model, no paid resource and no network beyond loopback: the granted
// capability is the Clay Forest soundscape extension of Agent Pool (examples/capability-extensions), an
// offline render from code; nothing is played. The script runs itself as an isolated run (Agent Pool
// src/isolation), starts the Portal web server with only the capability door on its hub, and plays the
// spawned agents itself with the per-task secrets Agent Pool would inject.
//
// Usage: node scripts/diagnostics/capability-grant-demo.js --port <port> [--out <dir>]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startIsolatedRun } from '../../packages/agent-pool-mcp/src/isolation/isolated-run.js';
import { assertDestination } from '../../packages/agent-pool-mcp/src/isolation/path-guard.js';
import { HARNESS_PROFILES } from '../../packages/agent-pool-mcp/src/runtime/paths.js';
import { SOUNDSCAPE, STEP, TEAM_MEMORY, WORKFLOW, demoPolicy, hubAgent } from './capability-grant-demo-parts.js';
import { requestFlows } from './capability-grant-demo-requests.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const POOL = path.join(REPO, 'packages', 'agent-pool-mcp');
const DESCRIPTOR = path.join(POOL, 'examples', 'capability-extensions', 'clay-forest', 'descriptor.json');
const PROFILES = [...HARNESS_PROFILES];

let { values } = parseArgs({
  options: {
    port: {
      type: 'string',
    },
    out: {
      type: 'string',
    },
  },
});
let port = Number(values.port);
if (!Number.isInteger(port) || port <= 0) {
  process.stderr.write('usage: capability-grant-demo.js --port <port> [--out <dir>]\n');
  process.exit(64);
}
let outDir = values.out ? path.resolve(values.out) : null;

let run = await startIsolatedRun({
  owner: 'capability-grant-demo',
  profiles: PROFILES,
  prefix: 'capability-grant-demo',
  clearEnv: [
    'PORTAL_STATE_DIR',
    'AGENT_PORTAL_CONFIG_DIR',
    'PORTAL_CONFIG_DIR',
    'PORTAL_CONFIG_PATH',
    'AGENT_POOL_LEDGER_DIR',
    'AGENT_POOL_ARTIFACTS_DIR',
    'AGENT_PORTAL_MEMORY_ROOT',
    'AGENT_PORTAL_SKILLS_ROOT',
  ],
  productEnv: (home) => {
    let portalHome = path.join(home, '.agent-portal');
    return {
      AGENT_POOL_LEDGER_DIR: path.join(portalHome, 'agent-pool-ledger'),
      AGENT_POOL_ARTIFACTS_DIR: path.join(portalHome, 'capability-artifacts'),
      AGENT_POOL_SECRET_STORE: 'none',
      PORTAL_SECRET_STORE: 'file',
      PORTAL_LOCAL_GATEWAY: 'off',
      AGENT_PORTAL_BUNDLED_SERVERS: '1',
      AGENT_PORTAL_PORT: String(port),
    };
  },
});

const { portalConfigPath } = await import('../../src/node/ops/portal-paths.js');
let configPath = assertDestination(portalConfigPath(), { profiles: PROFILES });
let policy = demoPolicy(DESCRIPTOR);
fs.mkdirSync(path.dirname(configPath), { recursive: true });
fs.writeFileSync(configPath, `${JSON.stringify({
  mcpServers: {},
  plugins: {
    'google-workspace': {
      enabled: false,
    },
  },
  agentPortal: {
    capabilities: policy,
  },
}, null, 2)}\n`);

const { capabilityPolicyErrors } = await import('../../packages/agent-pool-mcp/src/capabilities/policy.js');
const { ADAPTER_NAMES } = await import('../../packages/agent-pool-mcp/src/capabilities/adapters/index.js');
const { listRecords, recordsDir } = await import('../../packages/agent-pool-mcp/src/capabilities/records.js');
const { artifactStore } = await import('../../packages/agent-pool-mcp/src/capabilities/artifacts.js');
const { readHistory } = await import('../../packages/agent-pool-mcp/src/operations/operation-records.js');
const { taskScopeOf } = await import('../../packages/agent-pool-mcp/src/runner/agent-access.js');
const { getTaskSecretStore } = await import('../../packages/agent-pool-mcp/src/runner/task-secret-store.js');
const { startWebServer } = await import('../../src/node/server/web-server.js');
const { getStateGraph } = await import('../../src/node/state-graph.js');
const { prepareDelegationContext, recordPreparation } = await import('../../src/node/team-memory/delegation-context.js');
const { grantRows } = await import('../../src/node/resource-policy/capability-grant.js');

let checks = [];
function check(name, ok, detail = null) {
  checks.push({
    name,
    ok: Boolean(ok),
    detail,
  });
}

check('policy is valid', capabilityPolicyErrors(policy, { adapters: [...ADAPTER_NAMES] }).length === 0);

let sg = getStateGraph();

/** Intake of one task, then what Agent Pool's delegate_task does with its scope: bind it to a secret. */
async function intake(role, taskId) {
  let chat = sg.createChat({
    name: `${role} task`,
    adapter: 'pool',
    agent: role,
  }, 'capability-grant-demo');
  let args = {
    agent_slug: role,
    stage: 'execute',
    prompt: 'Render the scene soundscape.',
    capability_request: {
      workflowId: WORKFLOW,
      stepId: STEP,
      capabilities: [
        SOUNDSCAPE,
        'image.generate',
      ],
    },
  };
  let { preparation } = await prepareDelegationContext(sg, args, {
    contextChatId: chat.id,
    contextChat: sg.getChat(chat.id),
    projectId: null,
    teamMemory: TEAM_MEMORY,
    workspace: null,
  });
  recordPreparation(sg, chat.id, preparation);
  let scope = taskScopeOf(args.access_scope);
  let { secret } = getTaskSecretStore().mint({
    taskId,
    serverAssignedSlug: role,
    scope,
  });
  return {
    chatId: chat.id,
    taskId,
    role,
    secret,
    grant: scope.capabilities,
    preparation: {
      agentPrompt: Boolean(args.system_prompt),
      scopeFingerprint: scope.fingerprint,
      capabilities: preparation.scope.capabilities,
    },
  };
}

let designer = await intake('sound-designer', 'T-sound-designer');
let writer = await intake('writer', 'T-writer');
let foley = await intake('foley-assistant', 'T-foley');
let lead = await intake('audio-lead', 'T-audio-lead');
let deniedOf = (task, capability) => task.grant?.denied.find(item => item.capability === capability) ?? null;
check('intake grants the soundscape to the sound designer by its role grant', designer.grant?.capabilities[SOUNDSCAPE]?.source === 'role');
check('intake denies image.generate to the sound designer, though the task names it', Boolean(deniedOf(designer, 'image.generate')), deniedOf(designer, 'image.generate'));
check('naming the soundscape in the prompt and the request does not grant it to the writer', deniedOf(writer, SOUNDSCAPE)?.code === 'not_role_granted', deniedOf(writer, SOUNDSCAPE));
check('the foley assistant is within the step limits but holds no role grant', deniedOf(foley, SOUNDSCAPE)?.code === 'not_role_granted');
check('the audio lead may decide soundscape requests', lead.grant?.decide.includes(SOUNDSCAPE));
check('each grant shows the selected resource and its isolation', designer.grant?.capabilities[SOUNDSCAPE]?.resource === 'clay-forest-local' && Boolean(designer.grant?.capabilities[SOUNDSCAPE]?.isolation?.required), designer.grant?.capabilities[SOUNDSCAPE]?.isolation);

let { server, proxyManager } = startWebServer(path.join(run.home, 'projects'));
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
await proxyManager.pluginLoader.initAll();

let calls = [];
async function logged(who, tool, args, client) {
  let started = Date.now();
  let result = await client.call(tool, args);
  calls.push({
    who,
    tool,
    arguments: args,
    state: result?.state ?? null,
    reason: result?.error?.details?.reason ?? result?.error?.code ?? null,
    invocation: result?.invocation ?? null,
    ms: Date.now() - started,
  });
  return result;
}

let designerAgent = hubAgent(port, designer.secret);
let tools = await designerAgent.connect();
check('the hub lists the capability tools', tools.includes('capability_list') && tools.includes('capability_invoke'));
let listed = await logged('sound-designer', 'capability_list', {}, designerAgent);
check('discovery shows only granted capabilities', JSON.stringify(listed.capabilities.map(item => item.name)) === JSON.stringify([SOUNDSCAPE]));

let scene = {
  durationS: 4,
  seed: 11,
  gestures: [
    {
      atS: 1.2,
      kind: 'wing',
    },
  ],
  speech: [
    {
      startS: 2,
      endS: 3.6,
    },
  ],
  birds: [
    {
      id: 'left-near',
      x: -2,
      z: 2.5,
    },
    {
      id: 'right-far',
      x: 7,
      z: 15,
    },
  ],
};
let [withGesture, withoutGesture] = await Promise.all([
  logged('sound-designer', 'capability_invoke', {
    capability: SOUNDSCAPE,
    input: scene,
    request_id: 'scene-take-1',
  }, designerAgent),
  logged('sound-designer', 'capability_invoke', {
    capability: SOUNDSCAPE,
    input: {
      ...scene,
      seed: 12,
      gestures: [],
    },
    request_id: 'scene-take-2',
  }, designerAgent),
]);
let repeat = await logged('sound-designer', 'capability_invoke', {
  capability: SOUNDSCAPE,
  input: scene,
  request_id: 'scene-take-1',
}, designerAgent);
check('both renders succeeded with a WAV and a cue sheet', [withGesture, withoutGesture].every(item => item.state === 'succeeded' && item.artifacts.length === 2));
check('a repeated request is answered from the first result', repeat.state === 'deduplicated' && JSON.stringify(repeat.artifacts.map(item => item.ref)) === JSON.stringify(withGesture.artifacts.map(item => item.ref)));

let denials = [
  await logged('sound-designer', 'capability_invoke', {
    capability: 'image.generate',
    input: {
      prompt: 'clay bird',
    },
  }, designerAgent),
  await logged('sound-designer', 'capability_invoke', {
    capability: 'image.generate',
    input: {
      prompt: 'clay bird',
    },
    grant: {
      ...designer.grant,
      capabilities: {
        'image.generate': {
          effect: 'write',
          resources: [
            'mock-image',
          ],
          maxCost: 'free',
        },
      },
    },
  }, designerAgent),
  await logged('sound-designer', 'capability_invoke', {
    capability: SOUNDSCAPE,
    input: scene,
    resource: 'mock-image',
  }, designerAgent),
  await logged('sound-designer', 'capability_invoke', {
    capability: SOUNDSCAPE,
    input: scene,
    task_id: writer.taskId,
  }, designerAgent),
];
let writerAgent = hubAgent(port, writer.secret);
await writerAgent.connect();
denials.push(await logged('writer', 'capability_invoke', {
  capability: SOUNDSCAPE,
  input: scene,
}, writerAgent));
let anonymous = hubAgent(port, null);
await anonymous.connect();
denials.push(await logged('no secret', 'capability_invoke', {
  capability: SOUNDSCAPE,
  input: scene,
}, anonymous));
let forged = hubAgent(port, crypto.randomBytes(32).toString('hex'));
await forged.connect();
denials.push(await logged('forged secret', 'capability_invoke', {
  capability: SOUNDSCAPE,
  input: scene,
}, forged));
check('every denial is refused', denials.every(item => item.state === 'refused'));

let ledgerDir = process.env.AGENT_POOL_LEDGER_DIR;
let records = listRecords(recordsDir(ledgerDir), { limit: 50 });
let refused = records.filter(record => record.state === 'refused');
check('denials are recorded before dispatch', refused.length === denials.length && refused.every(record => record.dispatched === 0 && record.lease === null));
let rendered = records.filter(record => record.state === 'succeeded');
check('renders ran under operation leases', rendered.length === 2 && rendered.every(record => record.attempts[0]?.lease));
check('one render waited in the queue for the other (resource concurrency 1)', rendered.some(record => record.wait || record.timing.queueMs > 0));

let store = artifactStore(process.env.AGENT_POOL_ARTIFACTS_DIR);
let cuesOf = outcome => JSON.parse(fs.readFileSync(outcome.artifacts.find(item => item.path.endsWith('.json')).path, 'utf8'));
let cuesWith = cuesOf(withGesture);
let cuesWithout = cuesOf(withoutGesture);
check('wing cue only where the scene has a wing gesture', cuesWith.layers.wing.cues === 1 && cuesWithout.layers.wing.cues === 0);
check('the bed ducks under speech', cuesWith.ducking.measured.reductionDb > 6, cuesWith.ducking.measured);

let foleyAgent = hubAgent(port, foley.secret);
await foleyAgent.connect();
let leadAgent = hubAgent(port, lead.secret);
await leadAgent.connect();
let flows = await requestFlows({
  port,
  tasks: {
    foley: {
      ...foley,
      agent: foleyAgent,
    },
    lead: {
      ...lead,
      agent: leadAgent,
    },
    designer: {
      ...designer,
      agent: designerAgent,
    },
    writer: {
      ...writer,
      agent: writerAgent,
    },
  },
  logged,
  check,
  scene,
});
records = listRecords(recordsDir(ledgerDir), { limit: 50 });
let approvedRun = records.find(record => record.invocation === flows.foleyInvocation);
check('the approved run names its approval as the grant source', approvedRun?.grant?.capability?.source?.startsWith('approval:'), approvedRun?.grant?.capability);

let leased = records.filter(record => record.attempts.some(attempt => attempt.lease));
let history = readHistory(ledgerDir).filter(entry => leased.some(record => record.attempts.some(attempt => attempt.lease === entry.leaseId)));
check('every lease entry carries its isolation', history.length === 3 && history.every(entry => entry.isolation?.effective), history.map(entry => entry.isolation));
let trace = {
  intake: [
    designer,
    writer,
    foley,
    lead,
  ].map(task => ({
    taskId: task.taskId,
    role: task.role,
    chatId: task.chatId,
    preparation: task.preparation,
    grant: {
      fingerprint: task.grant?.fingerprint ?? null,
      workflowId: task.grant?.workflowId ?? null,
      stepId: task.grant?.stepId ?? null,
      requested: task.grant?.requested ?? [],
      decide: task.grant?.decide ?? [],
      rows: grantRows(task.grant),
    },
  })),
  requests: {
    http: flows.http,
    final: flows.requests,
  },
  hub: {
    server: 'capabilities',
    tools,
    calls,
  },
  invocations: records.map(record => ({
    invocation: record.invocation,
    state: record.state,
    capability: record.capability,
    taskId: record.taskId,
    grant: record.grant,
    resource: record.route?.resource ?? null,
    isolation: record.isolation ?? null,
    error: record.error ? {
      code: record.error.code,
      reason: record.error.details?.reason ?? null,
      message: record.error.message,
    } : null,
    dispatched: record.dispatched,
    lease: record.lease,
    wait: record.wait,
    timing: record.timing,
    outputs: record.outputs,
    duplicateOf: record.duplicateOf,
  })),
  leases: history.map(entry => ({
    leaseId: entry.leaseId,
    profile: entry.profile,
    lane: entry.lane,
    taskId: entry.taskId,
    label: entry.label,
    queueMs: entry.queueMs,
    execMs: entry.execMs,
    cleanupMs: entry.cleanupMs,
    exitReason: entry.exitReason,
    waitReasons: entry.waitReasons,
    isolation: entry.isolation ?? null,
  })),
  artifacts: withGesture.artifacts.concat(withoutGesture.artifacts).map(item => ({
    ref: item.ref,
    file: path.basename(item.path),
    manifest: store.manifest(item.ref),
  })),
  cues: {
    withGesture: cuesWith,
    withoutGesture: cuesWithout,
  },
};

if (outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'trace.json'), `${JSON.stringify(trace, null, 2)}\n`);
  for (let [name, outcome] of [
    [
      'soundscape-with-gesture.wav',
      withGesture,
    ],
    [
      'soundscape-without-gesture.wav',
      withoutGesture,
    ],
  ]) {
    fs.copyFileSync(outcome.artifacts.find(item => item.path.endsWith('.wav')).path, path.join(outDir, name));
  }
}
let failed = checks.filter(item => !item.ok);
process.stdout.write(`${JSON.stringify({
  ok: failed.length === 0,
  port,
  pid: process.pid,
  checks,
  calls,
}, null, 2)}\n`);
server.close();
proxyManager.stopAll();
process.exit(failed.length ? 1 : 0);
