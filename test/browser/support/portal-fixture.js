// The real Portal web server (built dist/web) on the test's isolated home, with fixture projects that have
// staged and unstaged Git changes and a few workflow cards. Project Graph and Agent Pool calls are answered
// in-process from the fixture files, so no MCP child process starts.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};

let git = (cwd, ...args) => execFileSync('git', args, { cwd, env: GIT_ENV });

/**
 * @param {string} repos
 * @param {string} name
 */
function createRepository(repos, name) {
  let dir = path.join(repos, name);
  fs.mkdirSync(path.join(dir, 'src/shared'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/index.js'), `export let name = '${name}';\n`);
  fs.writeFileSync(path.join(dir, 'src/shared/config.js'), 'export let port = 3000;\n');
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(dir, 'src/shared/config.js'), 'export let port = 4100;\nexport let owner = \'web-team\';\n');
  fs.writeFileSync(path.join(dir, 'src/new-file.js'), 'export {};\n');
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n\nFixture.\n`);
  git(dir, 'add', 'README.md');
  return dir;
}

/**
 * File tree and file text of the fixture repositories for the Explorer.
 * @param {string} repos
 * @param {any} payload
 */
function projectGraphAnswer(repos, payload) {
  let args = payload?.arguments || {};
  let text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  let inside = typeof args.path === 'string' && args.path.startsWith(repos) && fs.existsSync(args.path);
  if (payload?.name === 'get_skeleton' && inside) {
    let files = {};
    let walk = (dir, rel) => {
      for (let entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git') continue;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), `${rel}${entry.name}/`);
        else (files[rel || './'] ??= []).push(entry.name);
      }
    };
    walk(args.path, '');
    let imports = args.include?.includes('imports') ? { I: { 'src/index.js': ['./new-file.js'] } } : {};
    return text({ n: {}, X: {}, ...imports, L: {}, s: { files: Object.values(files).flat().length }, f: files, a: {} });
  }
  if (payload?.name === 'compact' && inside && fs.statSync(args.path).isFile()) {
    let content = fs.readFileSync(args.path, 'utf8');
    return text({ code: content, content, raw: content });
  }
  return text({ ok: true, files: [] });
}

/**
 * Start a local Portal in the test preload's isolated home.
 * @param {object} [options]
 * @param {boolean} [options.twoProjects] Move the third card to a second open project for tab comparisons.
 * @param {(payload: any) => Promise<void> | void} [options.beforeAnswer] Delays a Project Graph answer, which is read at
 *   the time of its request.
 * @returns {Promise<{base: string, server: import('node:http').Server, projectId: string, projectDir: string, secondProjectId?: string, stop: () => Promise<void>}>}
 */
export async function startPortalFixture({ twoProjects = false, beforeAnswer } = {}) {
  let home = os.homedir();
  if (!fs.existsSync(path.join(ROOT, 'dist/web/index.html'))) {
    throw new Error('dist/web is missing: run npm run build first');
  }
  fs.mkdirSync(path.join(home, '.agent-portal'), { recursive: true });
  let repos = fs.mkdtempSync(path.join(home, 'repos-'));
  let { updateConfig } = await import('../../../src/node/config-store.js');
  // The warning about the free space of this host would move the board. A threshold a test has set stays.
  updateConfig((config) => {
    config.agentPortal ??= {};
    config.agentPortal.hostResources = { lowDiskWarningMb: 0, ...config.agentPortal.hostResources };
  });
  let { startWebServer } = await import('../../../src/node/server/web-server.js');
  let { getWorkflowBoardService } = await import('../../../src/node/workflow-board-service.js');
  let { humanPrincipal } = await import('../../../src/node/server/principal.js');
  let { getStateGraph } = await import('../../../src/node/state-graph.js');
  let { server, proxyManager } = startWebServer(repos);
  proxyManager.requestFromChild = async (serverName, method, payload) => {
    if (serverName === 'agent-pool') return { content: [{ type: 'text', text: '{}' }] };
    let answer = projectGraphAnswer(repos, payload);
    await beforeAnswer?.(payload);
    return answer;
  };
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  let base = `http://127.0.0.1:${server.address().port}`;
  let openProject = async name => {
    let dir = createRepository(repos, name);
    let response = await fetch(`${base}/api/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ name, path: dir }),
    });
    if (!response.ok) throw new Error(`Could not open fixture project ${name} (HTTP ${response.status})`);
    let { id } = await response.json();
    if (!id) throw new Error(`Missing fixture project ID for ${name}`);
    return { id, dir };
  };
  let project = await openProject('storefront-web');
  let second = twoProjects ? await openProject('storefront-api') : null;
  let service = getWorkflowBoardService(proxyManager);
  service.ensureBoard();
  let principal = humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' });
  for (let index = 1; index <= 3; index += 1) {
    let target = second && index === 3 ? second : project;
    service.createOrUpdateCard({
      id: `fixture-card-${index}`,
      title: `Fixture card ${index}`,
      body: 'Fixture work item.',
      columnId: 'ready',
      domain: 'frontend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Fixture acceptance'],
      projectId: target.id,
      cwd: target.dir,
    }, principal);
  }
  return {
    base,
    server,
    projectId: project.id,
    projectDir: project.dir,
    secondProjectId: second?.id,
    async stop() {
      proxyManager.stopAll?.();
      let closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
      let sg = getStateGraph();
      await sg.flushChatWrites?.();
      sg.flush?.();
    },
  };
}
