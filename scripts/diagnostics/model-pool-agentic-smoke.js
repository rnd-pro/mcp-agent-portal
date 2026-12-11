/**
 * Agentic smoke: Agent Pool's OpenCode runner -> model pool gateway -> fake tool-calling provider.
 *
 * Proves a pool virtual model works in an agentic run: OpenCode offers its tools, the gateway routes the
 * turn to a route with tool calling, the fake provider asks for the `read` tool, OpenCode runs it, and the
 * tool result comes back through the gateway. No real provider, no key, no portal, no network beyond
 * 127.0.0.1. HOME, XDG dirs and the portal settings dir are temporary, and every process started here is
 * stopped at the end.
 *
 * Usage: node scripts/diagnostics/model-pool-agentic-smoke.js --gateway <model-pool-gateway-poc>/src/index.js
 *
 * Live mode: `--live-url http://127.0.0.1:<port> [--model pool/free]` runs the same task against a gateway
 * that is already running with real providers. The tenant token comes from MPG_TENANT_HARNESS_TOKEN in the
 * environment; the gateway holds the provider keys. Pass requires the answer to quote the file.
 * Needs the `opencode` CLI (2.x) on PATH.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

let { values } = parseArgs({
  options: {
    gateway: { type: 'string' },
    'live-url': { type: 'string' },
    model: { type: 'string' },
    timeout: { type: 'string' },
  },
});
let liveUrl = values['live-url'] ?? null;
if (!values.gateway && !liveUrl) {
  console.error('usage: node scripts/diagnostics/model-pool-agentic-smoke.js --gateway <gateway src/index.js> | --live-url <gateway root> [--model pool/<id>]');
  process.exit(2);
}
if (liveUrl && !process.env.MPG_TENANT_HARNESS_TOKEN) {
  console.error('live mode needs MPG_TENANT_HARNESS_TOKEN, the tenant token of the running gateway');
  process.exit(2);
}

const MAGIC = `MAGIC-${process.pid}`;
const TOKEN_ENV = 'MPG_TENANT_HARNESS_TOKEN';
// The real path: OpenCode asks before reading outside the project, and /var is a link to /private/var on macOS.
let root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'model-pool-agentic-')));
let home = path.join(root, 'home');
let settingsDir = path.join(root, 'settings');
let workspace = path.join(root, 'workspace');
for (let dir of [home, settingsDir, workspace]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(workspace, 'note.txt'), `The secret word is ${MAGIC}.\n`);

Object.assign(process.env, {
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, '.config'),
  XDG_DATA_HOME: path.join(home, '.local', 'share'),
  XDG_STATE_HOME: path.join(home, '.local', 'state'),
  XDG_CACHE_HOME: path.join(home, '.cache'),
  PORTAL_CONFIG_PATH: path.join(settingsDir, 'agent-portal.json'),
  PORTAL_STATE_DIR: path.join(root, 'state'),
  AGENT_POOL_LEDGER_DIR: path.join(root, 'ledger'),
  [TOKEN_ENV]: liveUrl ? process.env[TOKEN_ENV] : `smoke-${process.pid}-${Date.now()}`,
  FAKE_PROVIDER_KEY: 'fake-provider-key',
});
delete process.env.PORTAL_MCP_URL;

let providerTurns = [];

/** OpenRouter-shaped fake: a zero-priced tool model; asks for `read`, then answers with what it read. */
function startFakeProvider() {
  let model = {
    id: 'tool/model:free',
    pricing: {
      prompt: '0',
      completion: '0',
    },
    context_length: 128000,
    top_provider: {
      context_length: 128000,
      max_completion_tokens: 8192,
    },
    supported_parameters: [
      'tools',
      'tool_choice',
    ],
    architecture: {
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
  };
  let server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      if (req.url.endsWith('/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [model] }));
        return;
      }
      let json = JSON.parse(body);
      let toolMessages = json.messages.filter((message) => message.role === 'tool');
      let tools = (json.tools || []).map((tool) => tool.function?.name);
      providerTurns.push({
        tools: tools.length,
        toolResults: toolMessages.length,
      });
      let chunk = (delta, finish = null) => `data: ${JSON.stringify({
        id: 'smoke',
        object: 'chat.completion.chunk',
        created: 1,
        model: json.model,
        choices: [
          {
            index: 0,
            delta,
            finish_reason: finish,
          },
        ],
      })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (!toolMessages.length && tools.includes('read')) {
        res.write(chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              type: 'function',
              function: {
                name: 'read',
                arguments: JSON.stringify({ path: path.join(workspace, 'note.txt') }),
              },
            },
          ],
        }));
        res.write(chunk({}, 'tool_calls'));
      } else {
        let seen = toolMessages.map((message) => JSON.stringify(message.content)).join(' ').match(/MAGIC-\d+/)?.[0];
        res.write(chunk({
          role: 'assistant',
          content: toolMessages.length ? `TOOL SAW: ${seen || 'nothing'}` : 'NO TOOLS OFFERED',
        }));
        res.write(chunk({}, 'stop'));
      }
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function freePort() {
  return new Promise((resolve) => {
    let probe = http.createServer();
    probe.listen(0, '127.0.0.1', () => {
      let { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitHealthy(url) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`${url}/healthz`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('gateway did not become healthy');
}

let provider = null;
let gatewayProcess = null;
let ledger = null;
let failed = false;

/** Start the fake provider and a gateway over it; returns the gateway root. */
async function startLocalGateway() {
  provider = await startFakeProvider();
  let gatewayConfig = path.join(root, 'gateway.json');
  fs.writeFileSync(gatewayConfig, JSON.stringify({
    version: 3,
    revision: 'agentic-smoke',
    providers: {
      fake: {
        kind: 'openrouter',
        baseUrl: `http://127.0.0.1:${provider.address().port}/api`,
        credential: { env: 'FAKE_PROVIDER_KEY' },
      },
    },
    pools: {
      agentic: {
        require: { tools: true },
        routes: [
          {
            provider: 'fake',
            discover: 'free',
          },
        ],
      },
    },
    tenants: [
      {
        id: 'harness',
        tokenEnv: TOKEN_ENV,
        pools: ['agentic'],
      },
    ],
  }));
  let port = await freePort();
  ledger = path.join(root, 'gateway-ledger.jsonl');
  gatewayProcess = spawn(process.execPath, [
    path.resolve(values.gateway),
    'serve',
    '--config',
    gatewayConfig,
    '--port',
    String(port),
    '--ledger',
    ledger,
    '--parent-pid',
    String(process.pid),
  ], {
    env: process.env,
    stdio: [
      'ignore',
      'ignore',
      'inherit',
    ],
  });
  let url = `http://127.0.0.1:${port}`;
  await waitHealthy(url);
  return url;
}

try {
  let gatewayUrl = liveUrl ?? await startLocalGateway();
  let model = `model-pool/${values.model ?? (liveUrl ? 'pool/free' : 'pool/agentic')}`;
  let { createGatewayClient } = await import('../../src/node/plugins/model-pool/gateway-client.js');
  let { buildProviderDescriptor, writeProviderDescriptor } = await import('../../src/node/plugins/model-pool/provider-descriptor.js');
  let client = createGatewayClient({
    url: gatewayUrl,
    getToken: () => process.env[TOKEN_ENV],
  });
  writeProviderDescriptor(path.join(settingsDir, 'model-pool'), buildProviderDescriptor({
    url: gatewayUrl,
    tokenEnv: TOKEN_ENV,
    models: await client.models(),
  }));

  let { runOpencodeStreaming } = await import('../../packages/agent-pool-mcp/src/runner/opencode-runner.js');
  let started = Date.now();
  let result = await runOpencodeStreaming({
    prompt: 'Read note.txt in the current directory with the read tool and tell me the secret word.',
    cwd: workspace,
    model,
    timeout: Number(values.timeout ?? 120),
  });
  let ledgerLines = ledger ? fs.readFileSync(ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
  let report = {
    model,
    durationMs: Date.now() - started,
    response: result.response,
    exitCode: result.exitCode,
    toolCalls: (result.toolCalls || []).map((call) => call.name),
    toolResults: result.toolResults,
    errors: result.errors,
    providerTurns,
    gatewayLedger: ledgerLines.map((line) => `${line.virtualModel} -> ${line.routeProvider}/${line.routeModel}: ${line.status}`),
  };
  console.log(JSON.stringify(report, null, 2));
  failed = liveUrl
    ? !String(result.response).includes(MAGIC) || !(result.toolCalls || []).some((call) => call.name === 'read')
    : !String(result.response).includes(`TOOL SAW: ${MAGIC}`) || !providerTurns.some((turn) => turn.toolResults > 0);
  console.log(failed ? 'FAIL' : 'PASS: the tool loop ran through the pool');
} catch (error) {
  failed = true;
  console.error(`FAIL: ${error.stack || error.message}`);
} finally {
  gatewayProcess?.kill('SIGTERM');
  provider?.closeAllConnections();
  provider?.close();
  fs.rmSync(root, {
    recursive: true,
    force: true,
  });
}
process.exit(failed ? 1 : 0);
