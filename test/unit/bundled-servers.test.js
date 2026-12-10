import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { resolveServerLaunch } from '../../src/node/proxy/bundled-servers.js';

let npxSettings = {
  command: 'npx',
  args: [
    '-y',
    'agent-pool-mcp',
  ],
};

describe('resolveServerLaunch', () => {
  it('keeps the configured command outside the desktop harness', () => {
    let launch = resolveServerLaunch('agent-pool', npxSettings, {});
    assert.equal(launch.bundled, false);
    assert.equal(launch.command, 'npx');
    assert.deepEqual(launch.args, npxSettings.args);
  });

  it('runs agent-pool from the submodule with the backend Node in the harness', () => {
    let launch = resolveServerLaunch('agent-pool', npxSettings, { AGENT_PORTAL_BUNDLED_SERVERS: '1' });
    assert.equal(launch.bundled, true);
    assert.equal(launch.command, process.execPath);
    assert.match(launch.args[0], /packages[\\/]agent-pool-mcp[\\/]index\.js$/);
    assert.ok(fs.existsSync(launch.args[0]));
  });

  it('runs project-graph from its submodule entry in the harness', () => {
    let settings = {
      command: 'npx',
      args: [
        '-y',
        'project-graph-mcp',
      ],
    };
    let launch = resolveServerLaunch('project-graph', settings, { AGENT_PORTAL_BUNDLED_SERVERS: '1' });
    assert.equal(launch.bundled, true);
    assert.match(launch.args[0], /packages[\\/]project-graph-mcp[\\/]src[\\/]network[\\/]server\.js$/);
  });

  it('leaves servers without a submodule unchanged', () => {
    let settings = {
      command: 'npx',
      args: [
        '-y',
        '@modelcontextprotocol/server-filesystem',
      ],
    };
    let launch = resolveServerLaunch('filesystem', settings, { AGENT_PORTAL_BUNDLED_SERVERS: '1' });
    assert.equal(launch.bundled, false);
    assert.equal(launch.command, 'npx');
    assert.equal(path.basename(launch.args[1]), 'server-filesystem');
  });
});
