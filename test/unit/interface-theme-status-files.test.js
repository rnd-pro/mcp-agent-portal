import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { approveTheme, themeStatus } = await import('../../src/node/server/interface-theme-state.js');
const { inspectPackage } = await import('../../src/node/server/interface-themes.js');
const { isDemoRefusedPath } = await import('../../src/node/server/demo-refusals.js');

const THEME = 'sample-theme';
let gallery;

before(() => {
  gallery = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-status-'));
  let folder = path.join(gallery, 'interfaces', THEME);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'theme.js'), 'export default {};\n');
  fs.writeFileSync(path.join(folder, 'theme.css'), '.x{}\n');
  fs.writeFileSync(path.join(folder, 'agent-chat.tree.json'), '{}\n');
  fs.writeFileSync(path.join(folder, 'theme.json'), JSON.stringify({
    contract: 1,
    interfaceVersion: 1,
    id: THEME,
    name: 'Sample',
    version: '1.0.0',
    entry: 'theme.js',
    files: ['theme.js', 'theme.css', 'agent-chat.tree.json'],
    defaultTrees: { 'agent-chat': 'agent-chat.tree.json' },
  }));
});

after(() => {
  fs.rmSync(gallery, { recursive: true, force: true });
});

describe('an approved theme exposes the names the page needs to load it', () => {
  it('lists the entry, the stylesheets and the default trees of the approved package only', () => {
    let pkg = inspectPackage(gallery, THEME);
    assert.equal(pkg.ok, true);
    let approved = approveTheme(gallery, THEME, pkg.packageDigest);
    assert.equal(approved.ok, true);
    let status = themeStatus(gallery, THEME);
    assert.equal(status.status, 'available');
    assert.deepEqual(status.files, {
      entry: 'theme.js',
      styles: ['theme.css'],
      defaultTrees: { 'agent-chat': 'agent-chat.tree.json' },
    });
  });
});

describe('the public demo offers no interface theme', () => {
  let isMcp = (pathname) => pathname.startsWith('/mcp');

  it('refuses the actions and the files, and leaves the list to the empty demo answer', () => {
    assert.equal(isDemoRefusedPath('/api/interface-themes', isMcp), false);
    assert.equal(isDemoRefusedPath('/api/interface-themes/attempts', isMcp), true);
    assert.equal(isDemoRefusedPath('/interface-themes/sample-theme/digest/theme.js', isMcp), true);
  });

  it('refuses the MCP and gateway paths as before', () => {
    assert.equal(isDemoRefusedPath('/mcp/tools', isMcp), true);
    assert.equal(isDemoRefusedPath('/anthropic/v1/messages', isMcp), true);
  });

  it('leaves the present pages and APIs alone', () => {
    assert.equal(isDemoRefusedPath('/api/ui', isMcp), false);
    assert.equal(isDemoRefusedPath('/', isMcp), false);
  });
});
