import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { lintFile, resolveLintConfig } from '../../src/node/server/lint-service.js';

let base;
let plainProject;
let configuredProject;

before(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lint-projects-')));
  plainProject = path.join(base, 'plain');
  configuredProject = path.join(base, 'configured');
  fs.mkdirSync(path.join(plainProject, 'src'), { recursive: true });
  fs.mkdirSync(path.join(configuredProject, 'src'), { recursive: true });
  fs.writeFileSync(path.join(plainProject, 'src', 'quotes.js'), 'export let text = "double";\n');
  fs.writeFileSync(path.join(configuredProject, 'src', 'debug.js'), 'debugger;\nexport let text = "double";\n');
  fs.writeFileSync(path.join(configuredProject, 'eslint.config.js'), [
    'export default [',
    '  {',
    '    files: [\'**/*.js\'],',
    '    rules: {',
    '      \'no-debugger\': \'error\',',
    '    },',
    '  },',
    '];',
    '',
  ].join('\n'));
});

after(() => {
  fs.rmSync(base, {
    recursive: true,
    force: true,
  });
});

describe('lint per project', () => {
  it('uses the Portal configuration for a project without its own', async () => {
    assert.match(resolveLintConfig(plainProject), /eslint\.config\.js$/);
    assert.notEqual(path.dirname(resolveLintConfig(plainProject)), plainProject);
    let [result] = await lintFile(path.join(plainProject, 'src', 'quotes.js'), { projectRoot: plainProject });
    assert.equal(result.error, undefined, result.error);
    assert.deepEqual(result.messages.map((message) => message.ruleId), ['quotes']);
  });

  it('uses the configuration of the project the file belongs to', async () => {
    assert.equal(resolveLintConfig(configuredProject), path.join(configuredProject, 'eslint.config.js'));
    let [result] = await lintFile(path.join(configuredProject, 'src', 'debug.js'), { projectRoot: configuredProject });
    assert.equal(result.error, undefined, result.error);
    assert.deepEqual(result.messages.map((message) => message.ruleId), ['no-debugger']);
  });
});
