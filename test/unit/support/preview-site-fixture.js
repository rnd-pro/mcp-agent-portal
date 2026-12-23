import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// A small site repository with the script contract the preview publication relies on: a bare origin, the host's
// checkout of it, and a client that answers from the origin's main branch as the built site would.

const ALBUM_SCRIPT = `
import fs from 'node:fs';
let [slug, , source, , title] = process.argv.slice(2);
fs.mkdirSync('apps/' + slug + '/images', { recursive: true });
fs.cpSync(source, 'apps/' + slug + '/images', { recursive: true });
fs.writeFileSync('apps/' + slug + '/index.html', '<!doctype html><head><title>' + title + '</title></head>');
let registry = JSON.parse(fs.readFileSync('apps.registry.json', 'utf8'));
let entry = { slug, title, sourceDir: 'apps/' + slug, visibility: 'unlisted', home: null, links: [] };
let index = registry.demos.findIndex(demo => demo.slug === slug);
if (index < 0) registry.demos.push(entry); else registry.demos[index] = entry;
fs.writeFileSync('apps.registry.json', JSON.stringify(registry, null, 2) + '\\n');
let shares = JSON.parse(fs.readFileSync('shares.json', 'utf8'));
if (!shares.shares.some(share => !share.revoked && share.demos.includes(slug))) {
  shares.shares.push({ token: 'token-' + Math.random().toString(36).slice(2, 12), label: title, demos: [slug], revoked: false });
}
fs.writeFileSync('shares.json', JSON.stringify(shares, null, 2) + '\\n');
`;

const APP_SCRIPT = `
import fs from 'node:fs';
let [slug, title] = process.argv.slice(2);
let registry = JSON.parse(fs.readFileSync('apps.registry.json', 'utf8'));
if (registry.demos.some(demo => demo.slug === slug)) throw new Error('registered');
fs.mkdirSync('apps/' + slug, { recursive: true });
fs.writeFileSync('apps/' + slug + '/index.html', 'stub');
registry.demos.push({ slug, title, sourceDir: 'apps/' + slug, visibility: 'unlisted', home: null, links: [] });
fs.writeFileSync('apps.registry.json', JSON.stringify(registry, null, 2) + '\\n');
`;

const SHARE_SCRIPT = `
import fs from 'node:fs';
let [command, value, slug] = process.argv.slice(2);
let shares = JSON.parse(fs.readFileSync('shares.json', 'utf8'));
if (command === 'add') shares.shares.push({ token: 'token-' + Math.random().toString(36).slice(2, 12), label: value, demos: [slug], revoked: false });
else shares.shares.find(share => share.token === value).revoked = true;
fs.writeFileSync('shares.json', JSON.stringify(shares, null, 2) + '\\n');
`;

const CHECK_SCRIPT = `
import fs from 'node:fs';
if (fs.existsSync('broken')) {
  let { shares } = JSON.parse(fs.readFileSync('shares.json', 'utf8'));
  process.stderr.write('missing ' + shares.map(share => '/p/' + share.token + '/').join(' '));
  process.exit(1);
}
`;

const OLD_SHARE = {
  token: 'older-share-token',
  label: 'older',
  demos: [
    'older',
  ],
  revoked: false,
};

function write(dir, files) {
  for (let [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
}

/**
 * @param {string} dir
 * @param {string[]} args
 * @returns {string}
 */
export function gitIn(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: [
      'ignore',
      'pipe',
      'pipe',
    ],
  }).trim();
}

/**
 * @param {string} dir
 */
export function setIdentity(dir) {
  gitIn(dir, ['config', 'user.name', 'test']);
  gitIn(dir, ['config', 'user.email', 'test@example.invalid']);
  gitIn(dir, ['config', 'commit.gpgsign', 'false']);
}

/**
 * @param {string} root
 */
export function createSiteFixture(root) {
  let bare = path.join(root, 'site.git');
  let checkout = path.join(root, 'site');
  let json = value => `${JSON.stringify(value, null, 2)}\n`;
  fs.mkdirSync(checkout, { recursive: true });
  gitIn(root, ['init', '-q', '--bare', '-b', 'main', bare]);
  gitIn(checkout, ['init', '-q', '-b', 'main']);
  setIdentity(checkout);
  write(checkout, {
    'package.json': json({ name: 'site', version: '1.0.0', type: 'module', scripts: { 'ci:build': 'node scripts/check.mjs' } }),
    'package-lock.json': json({ name: 'site', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'site', version: '1.0.0' } } }),
    '.gitignore': 'node_modules/\ncoverage/\n',
    'apps.registry.json': json({
      version: 2,
      demos: [
        { slug: 'older', title: 'Older', sourceDir: 'apps/older', visibility: 'unlisted', home: null, links: [] },
      ],
    }),
    'shares.json': json({ shares: [OLD_SHARE] }),
    'apps/older/index.html': '<!doctype html><head></head>older',
    'scripts/createReviewAlbum.mjs': ALBUM_SCRIPT,
    'scripts/createStaticApp.mjs': APP_SCRIPT,
    'scripts/shareToken.mjs': SHARE_SCRIPT,
    'scripts/check.mjs': CHECK_SCRIPT,
    'scripts/staticDeploy.mjs': '',
  });
  gitIn(checkout, ['add', '-A']);
  gitIn(checkout, ['commit', '-q', '-m', 'chore: start the site']);
  gitIn(checkout, ['remote', 'add', 'origin', bare]);
  gitIn(checkout, ['push', '-q', 'origin', 'main']);
  // The host's checkout is on another branch with its own unfinished work: a publication may not depend on it.
  gitIn(checkout, ['checkout', '-q', '-b', 'other-work']);
  write(checkout, { 'unfinished.txt': 'left alone' });

  let show = file => execFileSync('git', ['show', `main:${file}`], { cwd: bare, stdio: ['ignore', 'pipe', 'ignore'] });
  let read = file => JSON.parse(show(file).toString('utf8'));

  // Someone else's push to main.
  function pushOther(files) {
    let other = fs.mkdtempSync(path.join(root, 'other-'));
    gitIn(root, ['clone', '-q', bare, other]);
    setIdentity(other);
    write(other, files);
    gitIn(other, ['add', '-A']);
    gitIn(other, ['commit', '-q', '-m', 'docs: change by someone else']);
    gitIn(other, ['push', '-q', 'origin', 'main']);
  }

  async function serve(address) {
    let respond = (body, status = 200, headers = {}) => {
      let response = new Response(body, { status, headers });
      Object.defineProperty(response, 'url', { value: address });
      return response;
    };
    let route = decodeURIComponent(new URL(address).pathname);
    if (route === '/apps.registry.json') {
      return respond(JSON.stringify({ demos: read('apps.registry.json').demos.filter(demo => demo.visibility === 'public') }));
    }
    let [, token, slug, file] = route.match(/^\/p\/([^/]+)\/([^/]+)\/(.*)$/) ?? [];
    let share = read('shares.json').shares.find(item => item.token === token && !item.revoked && item.demos.includes(slug));
    if (!share) return respond('missing', 404);
    try {
      let body = show(`apps/${slug}/${file || 'index.html'}`);
      let page = !file || file.endsWith('.html');
      return respond(page ? body.toString('utf8').replace('<head>', '<head>\n<meta name="robots" content="noindex">') : body, 200, { 'x-robots-tag': 'noindex, nofollow' });
    } catch {
      return respond('missing', 404);
    }
  }

  return {
    bare,
    checkout,
    pushOther,
    serve,
    read,
    show,
    commits: () => gitIn(bare, ['log', '--format=%s', 'main']).split('\n'),
    history: () => gitIn(bare, ['log', '--format=%B', 'main']),
    settings: {
      enabled: true,
      checkout,
      repository: bare,
      branch: 'main',
      siteUrl: 'https://previews.example.com',
    },
  };
}
