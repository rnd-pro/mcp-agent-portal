// The real Portal web server (built dist/web) on the test's isolated home, with one fixture project that has
// staged and unstaged Git changes and a few workflow cards. Project Graph and Agent Pool calls are answered
// in-process from the fixture files, so no MCP child process starts.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../../..');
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
 */
function createRepository(repos) {
  let dir = path.join(repos, 'storefront-web');
  fs.mkdirSync(path.join(dir, 'src/shared'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/index.js'), 'export let name = \'storefront-web\';\n');
  fs.writeFileSync(path.join(dir, 'src/shared/config.js'), 'export let port = 3000;\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# storefront-web\n');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(dir, 'src/shared/config.js'), 'export let port = 4100;\nexport let owner = \'web-team\';\n');
  fs.writeFileSync(path.join(dir, 'src/new-file.js'), 'export {};\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# storefront-web\n\nFixture.\n');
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
    return text({ n: {}, X: {}, I: {}, L: {}, s: { files: Object.values(files).flat().length }, f: files, a: {} });
  }
  if (payload?.name === 'compact' && inside && fs.statSync(args.path).isFile()) {
    let content = fs.readFileSync(args.path, 'utf8');
    return text({ code: content, content, raw: content });
  }
  return text({ ok: true, files: [] });
}

export async function startPortalFixture() {
  let home = os.homedir();
  if (!fs.existsSync(path.join(ROOT, 'dist/web/index.html'))) {
    throw new Error('dist/web is missing: run npm run build first');
  }
  fs.mkdirSync(path.join(home, '.agent-portal'), { recursive: true });
  let repos = fs.mkdtempSync(path.join(home, 'repos-'));
  let { startWebServer } = await import('../../../src/node/server/web-server.js');
  let { getWorkflowBoardService } = await import('../../../src/node/workflow-board-service.js');
  let { humanPrincipal } = await import('../../../src/node/server/principal.js');
  let { getStateGraph } = await import('../../../src/node/state-graph.js');
  let { server, proxyManager } = startWebServer(repos);
  proxyManager.requestFromChild = async (serverName, method, payload) => {
    if (serverName === 'agent-pool') return { content: [{ type: 'text', text: '{}' }] };
    return projectGraphAnswer(repos, payload);
  };
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  let base = `http://127.0.0.1:${server.address().port}`;
  let post = async (route, body) => (await fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify(body),
  })).json();

  let dir = createRepository(repos);
  let project = await post('/api/projects/open', { name: 'storefront-web', path: dir });
  let service = getWorkflowBoardService(proxyManager);
  service.ensureBoard();
  let principal = humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' });
  for (let index = 1; index <= 3; index += 1) {
    service.createOrUpdateCard({
      id: `fixture-card-${index}`,
      title: `Fixture card ${index}`,
      body: 'Fixture work item.',
      columnId: 'ready',
      domain: 'frontend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Fixture acceptance'],
      projectId: project.id,
      cwd: dir,
    }, principal);
  }
  return {
    base,
    projectId: project.id,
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
