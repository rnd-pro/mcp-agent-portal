// Parts of the capability grant demo (capability-grant-demo.js): the synthetic policy and Team Memory, and a
// minimal MCP client of the hub that carries a task secret the way a spawned agent does.

export const SOUNDSCAPE = 'custom.clay-forest.soundscape';
export const WORKFLOW = 'clay-forest-scene';
export const STEP = 'soundscape';

/**
 * The synthetic capability policy: explicit role grants (the soundscape for sound designers, mock images for
 * illustrators, the audio lead decides soundscape requests, the foley assistant holds nothing), the
 * soundscape extension limited to two roles at one workflow step, and a mock image resource limited to
 * illustrators.
 * @param {string} descriptor absolute path of the extension descriptor
 */
export function demoPolicy(descriptor) {
  return {
    costCeiling: 'subscription',
    roleGrants: {
      'sound-designer': {
        grant: [
          SOUNDSCAPE,
        ],
      },
      illustrator: {
        grant: [
          'image.generate',
        ],
      },
      'audio-lead': {
        grant: [],
        decide: [
          SOUNDSCAPE,
        ],
      },
      'foley-assistant': {
        grant: [],
      },
    },
    extensions: [
      descriptor,
    ],
    resources: {
      'clay-forest-local': {
        capabilities: [
          SOUNDSCAPE,
        ],
        kind: 'local',
        adapter: 'clay-forest-soundscape',
        cost: 'free',
        operationProfile: 'light-test',
        limits: {
          concurrency: 1,
          timeoutS: 60,
        },
      },
      'mock-image': {
        capabilities: [
          'image.generate',
        ],
        kind: 'mock',
        adapter: 'mock',
        cost: 'free',
      },
    },
    global: {
      'image.generate': {
        resource: 'mock-image',
        roles: [
          'illustrator',
        ],
      },
    },
    workflows: {
      [WORKFLOW]: {
        steps: {
          [STEP]: {
            [SOUNDSCAPE]: {
              resource: 'clay-forest-local',
              roles: [
                'sound-designer',
                'foley-assistant',
              ],
            },
          },
        },
      },
    },
  };
}

// Synthetic Team Memory: the role prompt and one context document, from memory, no cloud call.
export const TEAM_MEMORY = {
  open: () => ({
    catalog: async () => new Map([
      [
        'contexts/global/core.md',
        'synthetic-core-doc',
      ],
    ]),
    metadataCatalog: async () => [],
    documentByPath: async () => ({
      text: 'Synthetic core context of the demo.',
      revision: '1',
      link: 'synthetic',
    }),
    resolveAgent: async slug => ({
      prompt: `You are the ${slug}.`,
    }),
    used: () => ({}),
    stats: () => ({
      revisionChecks: 0,
      exports: 0,
      cacheHits: 0,
      bytes: 0,
    }),
  }),
};

/** A minimal MCP client over the hub's Streamable HTTP endpoint, carrying a task secret like a spawned agent. */
export function hubAgent(port, secret) {
  let session = null;
  let id = 0;
  async function rpc(method, params = {}) {
    let headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (secret) headers['x-agent-portal-task-secret'] = secret;
    if (session) headers['mcp-session-id'] = session;
    let response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++id,
        method,
        params,
      }),
    });
    session ??= response.headers.get('mcp-session-id');
    let body = await response.json();
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  }
  return {
    async connect() {
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: {
          name: 'capability-grant-demo',
          version: '1',
        },
      });
      return (await rpc('tools/list')).tools.map(tool => tool.name);
    },
    async call(name, args) {
      let result = await rpc('tools/call', {
        name,
        arguments: args,
      });
      return result.structuredContent ?? JSON.parse(result.content?.[0]?.text ?? 'null');
    },
  };
}
