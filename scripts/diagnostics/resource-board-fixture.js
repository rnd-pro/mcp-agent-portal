// Synthetic Resource Groups board fixture of resource-board-demo.js and isolation-rollout-preview.js: three
// groups, two pending capability requests (approval and reassignment) and two invocations of the Clay Forest
// soundscape (one rendered under an operation lease, one refused), plus partial host profiles for the editor.
// The product modules are loaded inside seedResourceBoard, so call it only after startIsolatedRun: they resolve
// the profile paths when loaded.
import fs from 'node:fs';
import path from 'node:path';

import { SOUNDSCAPE, STEP, WORKFLOW } from './capability-grant-demo-parts.js';

const GROUPS = [
  {
    name: 'scene-art',
    description: 'Illustration and layout (synthetic)',
    profiles: [
      {
        provider: 'codex',
        model: 'default',
      },
    ],
  },
  {
    name: 'scene-audio',
    description: 'Soundscape and foley (synthetic)',
    profiles: [
      {
        provider: 'codex',
        model: 'default',
      },
      {
        provider: 'gemini',
        model: 'default',
      },
    ],
  },
  {
    name: 'review',
    description: 'Decides capability requests (synthetic)',
    profiles: [],
  },
];

/**
 * Variables the seeded invocations need in the isolated run: artifacts inside its home, no secret lookups.
 * @param {string} home the isolated HOME
 * @returns {Record<string, string>}
 */
export function boardFixtureEnv(home) {
  return {
    AGENT_POOL_ARTIFACTS_DIR: path.join(home, '.agent-portal', 'capability-artifacts'),
    AGENT_POOL_SECRET_STORE: 'none',
  };
}

/**
 * Host profiles with some fields left out: the editor shows the inherited GPU and disk apart from an explicit 0.
 * @returns {Record<string, Record<string, number>>}
 */
export function partialHostProfiles() {
  return {
    'render-preview': {
      cpu: 2,
      ramMb: 2048,
    },
    'cpu-only': {
      cpu: 4,
      gpu: 0,
      diskMb: 0,
    },
  };
}

/**
 * Creates the projects root (the working directory of the MCP servers the web server starts, so it must exist)
 * with the board's groups, then seeds the requests and invocations from the saved capability policy.
 * @param {string} projectsRoot
 * @returns {Promise<{requests: string[], invocations: string[]}>} request ids or refusal codes, invocation states
 */
export async function seedResourceBoard(projectsRoot) {
  const { readConfig } = await import('../../src/node/config-store.js');
  const { createGroup } = await import('../../packages/agent-pool-mcp/src/tools/groups.js');
  const { invokeCapability } = await import('../../packages/agent-pool-mcp/src/capabilities/invoke.js');
  const { proposeRequest, requestsDir } = await import('../../packages/agent-pool-mcp/src/capabilities/requests.js');
  const { resolveCapabilityPolicy } = await import('../../packages/agent-pool-mcp/src/capabilities/policy.js');
  const { intakeCapabilityGrant } = await import('../../src/node/resource-policy/capability-grant.js');

  fs.mkdirSync(projectsRoot, {
    recursive: true,
  });
  for (let group of GROUPS) {
    createGroup(projectsRoot, group);
  }

  let config = readConfig();
  let policy = resolveCapabilityPolicy(config.agentPortal.capabilities);
  let step = {
    workflowId: WORKFLOW,
    stepId: STEP,
    capabilities: [
      SOUNDSCAPE,
    ],
  };
  let grantOf = role => intakeCapabilityGrant({
    config,
    role,
    request: step,
  });
  let requests = requestsDir(process.env.AGENT_POOL_LEDGER_DIR);
  let seeded = [
    proposeRequest(requests, {
      policy,
      grant: grantOf('foley-assistant'),
      taskId: 'T-foley',
      capability: SOUNDSCAPE,
      kind: 'approval',
      reason: 'Footstep layer for the clay forest scene.',
    }),
    proposeRequest(requests, {
      policy,
      grant: grantOf('writer'),
      taskId: 'T-writer',
      capability: SOUNDSCAPE,
      kind: 'reassignment',
      toRole: 'sound-designer',
      reason: 'The scene needs a soundscape; the sound designer holds it.',
    }),
  ];
  let invoke = (role, taskId) => invokeCapability({
    capability: SOUNDSCAPE,
    input: {
      durationS: 3,
      seed: 5,
      gestures: [],
      speech: [],
      birds: [],
    },
    projectId: null,
    workflowId: WORKFLOW,
    stepId: STEP,
    taskId,
    consumer: {
      role,
    },
    grant: grantOf(role),
  });
  let invocations = [
    await invoke('sound-designer', 'T-sound-designer'),
    await invoke('writer', 'T-writer'),
  ];
  return {
    requests: seeded.map(result => result.ok ? result.request.id : result.code),
    invocations: invocations.map(outcome => `${outcome.invocation} ${outcome.state}`),
  };
}
