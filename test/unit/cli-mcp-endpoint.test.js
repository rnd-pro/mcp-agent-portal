import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCliMcpEndpoint } from '../../src/node/ops/cli-mcp-endpoint.js';

describe('CLI MCP endpoint', () => {
  it('preserves the owning backend port and chat identity', () => {
    let endpoint = resolveCliMcpEndpoint('http://127.0.0.1:57387/mcp?chatId=chat-1');
    assert.equal(endpoint.port, '57387');
    assert.equal(endpoint.searchParams.get('chatId'), 'chat-1');
    assert.equal(resolveCliMcpEndpoint(undefined), null);
  });

  it('rejects endpoints that could expose a task secret outside the local MCP service', () => {
    for (let value of [
      'not a URL',
      'https://127.0.0.1:57387/mcp',
      'http://example.com/mcp',
      'http://127.0.0.1.example.com/mcp',
      'http://user@127.0.0.1:57387/mcp',
      'http://127.0.0.1:57387/other',
      'http://127.0.0.1:57387/mcp#fragment',
    ]) {
      assert.throws(() => resolveCliMcpEndpoint(value), /PORTAL_MCP_URL/);
    }
  });

  it('finds the current shared registry filename for an explicit project', () => {
    let root = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-mcp-registry-'));
    try {
      let backends = path.join(root, 'backends');
      let project = path.join(root, 'project');
      fs.mkdirSync(backends);
      fs.writeFileSync(path.join(backends, 'portal.json'), JSON.stringify({
        pid: process.pid,
        port: 57387,
        project,
      }));
      let cli = fileURLToPath(new URL('../../bin/mcp-agent-portal.js', import.meta.url));
      let output = execFileSync(process.execPath, [cli, 'hub', 'mcp-url', '--project', project], {
        encoding: 'utf8',
        env: { ...process.env, PORTAL_LOCAL_GATEWAY_DIR: root },
      });
      assert.equal(output.trim(), 'http://127.0.0.1:57387/mcp');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
