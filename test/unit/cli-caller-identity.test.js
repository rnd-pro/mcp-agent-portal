import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/mcp-agent-portal.js');
const AGENT_SECRET = 'agent-run-secret-value';

describe('CLI caller identity for stop and restart', () => {
  let tmpDir;
  let server;
  let port;
  let seen;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-caller-identity-'));
    seen = [];
    server = http.createServer((req, res) => {
      let secret = req.headers['x-agent-portal-task-secret'];
      seen.push({ path: req.url, secret: secret ?? null });
      let agent = secret === AGENT_SECRET;
      res.writeHead(agent ? 403 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(agent ? { error: 'Agent run "implementer" may not process.stop.' } : { ok: true, message: 'Restarting...' }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    let gateway = path.join(tmpDir, '.local-gateway');
    fs.mkdirSync(path.join(gateway, 'backends'), { recursive: true });
    fs.writeFileSync(path.join(gateway, 'backends', 'portal.json'), JSON.stringify({
      port,
      pid: process.pid,
      name: 'stub',
      project: fs.realpathSync(tmpDir),
      startedAt: Date.now(),
    }));
  });

  after(() => {
    server?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const cli = (command, env = {}) => run(process.execPath, [CLI, command], {
    cwd: tmpDir,
    env: {
      ...process.env,
      HOME: tmpDir,
      AGENT_PORTAL_TASK_SECRET: '',
      ...env,
    },
  }).then(
    out => ({ code: 0, stdout: out.stdout, stderr: out.stderr }),
    err => ({ code: err.code, stdout: err.stdout, stderr: err.stderr }),
  );

  it('an agent run with its task secret is refused stop and exits non-zero', async () => {
    let result = await cli('stop', { AGENT_PORTAL_TASK_SECRET: AGENT_SECRET });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /may not process\.stop/);
    assert.doesNotMatch(result.stdout, /Stopping portal backend/);
    assert.ok(!result.stderr.includes(AGENT_SECRET));
    assert.equal(seen.at(-1).secret, AGENT_SECRET);
  });

  it('a session without a task secret is sent unidentified and not refused by the stub', async () => {
    let result = await cli('stop');
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Stopping portal backend/);
    assert.equal(seen.at(-1).secret, null);
  });
});
