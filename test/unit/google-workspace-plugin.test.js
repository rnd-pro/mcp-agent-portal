// The plugin's own wiring: the hub server it registers asks Drive where a file lies before a linked folder releases it.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { AGENT_ROUTE_META } from '../../src/node/google-workspace/agent-servers.js';
import { portalStateDir } from '../../src/node/ops/portal-paths.js';
import { init } from '../../src/node/plugins/google-workspace/index.js';
import { createPluginScope } from '../../src/node/plugins/plugin-services.js';
import { GOOGLE_TOOLS } from './fixtures/google-workspace-tools.js';

const FOLDER = 'linked-folder-0000000001';
const INSIDE = 'file-inside-folder-000001';
const ELSEWHERE = 'file-elsewhere-0000000001';
const PARENTS = {
  [INSIDE]: FOLDER,
  [ELSEWHERE]: 'another-folder-0000000001',
};
const realFetch = globalThis.fetch;

function answer(value) {
  return new Response(JSON.stringify(value), {
    headers: {
      'content-type': 'application/json',
    },
  });
}

describe('google-workspace plugin', () => {
  let dir = path.join(portalStateDir(), 'google-workspace');
  let scope;

  afterEach(async () => {
    globalThis.fetch = realFetch;
    await scope?.dispose();
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  it('releases a file of a linked folder by what Drive says of its parents', async () => {
    fs.mkdirSync(dir, {
      recursive: true,
    });
    for (let [name, value] of Object.entries({
      'client.json': {
        clientId: 'fixture-client',
        type: 'desktop',
      },
      'account.json': {
        account: 'owner@example.com',
        scopes: [],
      },
      'secrets.json': {
        'google-client-secret': 'fixture',
        'google-refresh-token': 'fixture',
      },
    })) fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
    let downloads = [];
    globalThis.fetch = async (url, options = {}) => {
      let address = new URL(String(url));
      if (address.hostname === 'oauth2.googleapis.com') {
        return answer({
          access_token: 'fixture',
          expires_in: 3600,
        });
      }
      if (address.pathname.includes('/files/')) {
        let id = address.pathname.split('/').at(-1);
        let fields = address.searchParams.get('fields').split(',');
        return answer(Object.fromEntries(Object.entries({
          parents: [PARENTS[id]],
          mimeType: 'application/pdf',
        }).filter(([name]) => fields.includes(name))));
      }
      let { id, method, params } = JSON.parse(String(options.body));
      if (method === 'tools/call') downloads.push(params.arguments.fileId);
      return answer({
        jsonrpc: '2.0',
        id,
        result: method === 'tools/list' ? {
          tools: GOOGLE_TOOLS.drive,
        } : {
          content: [],
        },
      });
    };
    let servers = {};
    scope = createPluginScope({
      provide: () => () => {},
    });
    await init({
      mcpProxy: {
        registerServer(name, server) {
          servers[name] = server;
          return () => {};
        },
      },
    }, {}, scope);
    let refusals = [];
    for (let fileId of [INSIDE, ELSEWHERE]) {
      let result = await servers['google-drive'].request('tools/call', {
        name: 'google_drive_download_file_content',
        arguments: {
          fileId,
        },
        _meta: {
          [AGENT_ROUTE_META]: {
            verified: true,
            role: 'developer',
            stage: 'execute',
            taskFiles: [FOLDER],
            releasedFiles: [FOLDER],
            releasedFolders: [FOLDER],
          },
        },
      });
      refusals.push(result.structuredContent?.refused ?? null);
    }
    assert.deepEqual(refusals, [null, 'not_linked']);
    assert.deepEqual(downloads, [INSIDE]);
  });
});
