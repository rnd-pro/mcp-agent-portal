// The settings history in readable form: versions saved within one second stay distinct and numbered, each
// with its source (recorded for a restore, otherwise inferred from what it changed), and a restore preview
// names its consequences, such as MCP servers it would remove, without any secret value.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { describeVersions, restoreConsequences } from '../../src/node/ops/config-history.js';

const AT = '2026-01-01T10:00:00.';

describe('readable settings history', () => {
  it('numbers versions saved within one second and names where each came from', () => {
    let listing = {
      revision: 'cccc000000000000',
      backups: [
        {
          id: 'b2',
          createdAt: Date.parse(`${AT}150Z`),
          revision: 'bbbb000000000000',
        },
        {
          id: 'b1',
          createdAt: Date.parse(`${AT}120Z`),
          revision: 'aaaa000000000000',
        },
      ],
      history: [
        {
          at: `${AT}100Z`,
          reason: 'writeConfig',
          to: 'aaaa000000000000ffff',
          changed: [
            {
              path: 'mcpServers.search',
              change: 'added',
            },
          ],
        },
        {
          at: `${AT}120Z`,
          reason: 'updateConfig',
          to: 'bbbb000000000000ffff',
          backupId: 'b1',
          changed: [
            {
              path: 'agentPortal.hostResources',
              change: 'added',
            },
          ],
        },
        {
          at: `${AT}150Z`,
          reason: 'rollback from the settings history',
          to: 'cccc000000000000ffff',
          backupId: 'b2',
          changed: [],
        },
      ],
    };
    let { current, versions } = describeVersions(listing);
    assert.deepEqual(versions.map(version => [version.number, version.createdAt % 1000, version.source.kind, version.source.inferred, version.replacedBySource.kind]), [
      [
        2,
        150,
        'operation-profiles',
        true,
        'restore',
      ],
      [
        1,
        120,
        'mcp-servers',
        true,
        'operation-profiles',
      ],
    ]);
    assert.equal(current.source.kind, 'restore');
    assert.equal(current.source.inferred, false);
  });

  it('names the MCP servers a restore removes or adds back, and secrets it replaces, without values', () => {
    let consequences = restoreConsequences([
      {
        path: 'mcpServers.agent-pool',
        change: 'removed',
        current: '(object)',
        restored: '(none)',
      },
      {
        path: 'mcpServers.search',
        change: 'added',
        current: '(none)',
        restored: '(object)',
      },
      {
        path: 'mcpServers.search-fixture.env.SEARCH_API_KEY',
        change: 'changed',
        secret: true,
        current: '(redacted)',
        restored: '(redacted)',
      },
      {
        path: 'agentPortal.hostResources',
        change: 'removed',
        current: '(object)',
        restored: '(none)',
      },
    ]);
    assert.deepEqual(consequences, [
      {
        kind: 'removes-mcp-server',
        subject: 'agent-pool',
      },
      {
        kind: 'adds-mcp-server',
        subject: 'search',
      },
      {
        kind: 'changes-mcp-server',
        subject: 'search-fixture',
      },
      {
        kind: 'replaces-secret',
        subject: 'mcpServers.search-fixture.env.SEARCH_API_KEY',
      },
      {
        kind: 'changes-operation-profiles',
        subject: 'agentPortal.hostResources',
      },
    ]);
  });
});
