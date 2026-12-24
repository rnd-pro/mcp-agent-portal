import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { instructionExcludes } from '../../packages/agent-pool-mcp/src/runner/instruction-files.js';
import { createClaudeAdapter } from '../../src/node/adapters/claude.js';
import { validatePolicyDocument } from '../../src/node/resource-policy/policy-editor.js';

describe('standing reasoning effort of the direct Claude adapter', () => {
  let dir;
  let launchFile;
  let previous = {};

  async function launch(reasoningEffort, modelRouting) {
    process.env.AGENT_POOL_MODEL_ROUTING = JSON.stringify(modelRouting);
    await createClaudeAdapter().run({
      prompt: 'p',
      cwd: dir,
      reasoningEffort,
    });
    let { argv, env } = JSON.parse(fs.readFileSync(launchFile, 'utf8'));
    return {
      efforts: argv.flatMap((arg, index) => arg === '--effort' ? [argv[index + 1]] : []),
      env,
    };
  }

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-adapter-effort-'));
    launchFile = path.join(dir, 'launch.json');
    fs.writeFileSync(path.join(dir, 'claude'), [
      '#!/usr/bin/env node',
      `require('node:fs').writeFileSync(${JSON.stringify(launchFile)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env.CLAUDE_CODE_EFFORT_LEVEL ?? null, port: process.env.AGENT_PORTAL_PORT ?? null }));`,
      `console.log(JSON.stringify({ type: 'result', result: 'ok' }));`,
    ].join('\n'), { mode: 0o755 });
    for (let key of ['PATH', 'AGENT_POOL_MODEL_ROUTING', 'CLAUDE_CODE_EFFORT_LEVEL', 'AGENT_PORTAL_PORT']) previous[key] = process.env[key];
    process.env.PATH = `${dir}${path.delimiter}${process.env.PATH}`;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  });

  after(() => {
    for (let [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('passes the chat stage effort, caps a higher request and passes nothing without the setting', async () => {
    let policy = {
      reasoningEffort: {
        default: 'low',
      },
    };
    for (let requested of [undefined, 'high']) {
      assert.deepEqual(await launch(requested, policy), {
        efforts: ['low'],
        env: 'low',
      });
    }
    assert.deepEqual(await launch('high', {}), {
      efforts: [],
      env: null,
    });
  });

  it('leaves out the instruction files above the run and all attribution', async () => {
    await launch(undefined, {});
    let { argv } = JSON.parse(fs.readFileSync(launchFile, 'utf8'));
    let settings = JSON.parse(argv[argv.indexOf('--settings') + 1]);
    assert.deepEqual(settings.claudeMdExcludes, instructionExcludes(dir));
    assert.deepEqual(settings.attribution, {
      commit: '',
      pr: '',
      sessionUrl: false,
    });
  });

  it('does not pass the port this Portal listens on to the run', async () => {
    process.env.AGENT_PORTAL_PORT = '45001';
    await launch(undefined, {});
    assert.equal(JSON.parse(fs.readFileSync(launchFile, 'utf8')).port, null);
  });

  it('is validated by the resource editor like the other policy values', () => {
    let errors = modelRouting => validatePolicyDocument({
      providers: null,
      modelRouting,
    });
    assert.deepEqual(errors({
      reasoningEffort: {
        default: 'low',
        stages: {
          audit: 'medium',
        },
      },
    }), []);
    assert.deepEqual(errors({
      reasoningEffort: {
        default: 'minimal',
        stages: {
          audit: 'turbo',
        },
      },
    }), [
      'modelRouting.reasoningEffort.stages.audit: must be one of low, medium, high, xhigh, max',
      'modelRouting.reasoningEffort.default: must be one of low, medium, high, xhigh, max',
    ]);
    assert.deepEqual(errors({ reasoningEffort: 'low' }), ['modelRouting.reasoningEffort: must be an object']);
  });
});
