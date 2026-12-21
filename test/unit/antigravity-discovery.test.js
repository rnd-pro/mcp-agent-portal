import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseAntigravityModelsOutput } from '../../src/node/adapters/antigravity-discovery.js';
import { createAntigravityAdapter } from '../../src/node/adapters/antigravity.js';
import { getProviderAuthStatus } from '../../src/node/server/routes/settings-routes.js';

describe('Antigravity model discovery and direct adapter', () => {
  let oldPath;
  let tmpDir;

  beforeEach(() => {
    oldPath = process.env.PATH;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-adapter-test-'));
    process.env.PATH = `${tmpDir}${path.delimiter}${oldPath}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses agy models table output into clean slugs and display names', () => {
    let stdout = [
      'INFO starting model lookup',
      'gemini-4-neon-low             Gemini Neon (Low)',
      'gemini-4-neon-high            Gemini Neon (High)',
      'claude-sonnet-4-6-thinking    Claude Sonnet 4.6 (Thinking)',
      'gemini-4-neon-low             Duplicate Ignored',
      '',
    ].join('\n');

    assert.deepEqual(parseAntigravityModelsOutput(stdout), [
      { id: 'gemini-4-neon-low', displayName: 'Gemini Neon (Low)' },
      { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)' },
      { id: 'claude-sonnet-4-6-thinking', displayName: 'Claude Sonnet 4.6 (Thinking)' },
    ]);
  });

  it('runs direct antigravity adapter without unsupported --cwd flag and normalizes stream-json output', async () => {
    let argsFile = path.join(tmpDir, 'args.json');
    let fakeAgy = path.join(tmpDir, 'agy');
    fs.writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ event: 'init', conversation_id: 'c1', init: { model: 'gemini-4-neon-low', cwd: process.cwd(), tools: [] } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'hello from agy' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'hello from agy\\n', num_turns: 1 } }));
`);
    fs.chmodSync(fakeAgy, 0o755);

    let adapter = createAntigravityAdapter();
    let result = await adapter.run({
      prompt: 'say hello',
      cwd: tmpDir,
      model: 'gemini-4-neon-low',
      timeout: 5,
    });

    let argv = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(argv.includes('--cwd'), false);
    assert.ok(argv.includes('--output-format'));
    assert.ok(argv.includes('stream-json'));
    assert.equal(result.exitCode, 0);
    assert.equal(result.response, 'hello from agy');
  });

  it('reports antigravity auth diagnostics cleanly and stays passive when probeCli is false', () => {
    let passive = getProviderAuthStatus({ probeCli: false });
    assert.equal(passive.providers.antigravity.installed, null);
    assert.equal(passive.providers.antigravity.version, null);
    assert.equal(passive.providers.antigravity.authenticated, null);

    let signedIn = getProviderAuthStatus({
      commandVersion: cmd => cmd === 'agy' ? 'agy 1.6.1' : null,
      commandText: cmd => cmd === 'agy' ? 'Signed in as user@example.com (Google OAuth).' : '',
    });
    assert.equal(signedIn.providers.antigravity.installed, true);
    assert.equal(signedIn.providers.antigravity.version, 'agy 1.6.1');
    assert.equal(signedIn.providers.antigravity.authenticated, true);
    assert.equal(signedIn.providers.antigravity.authSource, 'google-oauth');
  });
});
