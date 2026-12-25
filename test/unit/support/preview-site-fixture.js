import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import './direct-git.js';

// A small site repository with one command for previews, as the publication expects it: a bare origin, the host's
// checkout of it, and a file outside both that says what the live check of the command finds.

let previewScript = liveFile => `
import fs from 'node:fs';
import { parseArgs } from 'node:util';
let { positionals: [action], values: { slug, title, source, revision, timeout } } = parseArgs({
  allowPositionals: true,
  options: { slug: { type: 'string' }, title: { type: 'string' }, source: { type: 'string' }, revision: { type: 'string' }, timeout: { type: 'string' } },
});
let read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
let write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\\n');
let config = read('shares.json');
if (action === 'verify') {
  let state = () => read(${JSON.stringify(liveFile)});
  let own = config.shares.filter(item => item.demos.includes(slug));
  let active = own.some(item => !item.revoked);
  let page = fs.readFileSync('apps/' + slug + '/index.html', 'utf8');
  fs.appendFileSync(${JSON.stringify(`${liveFile}.calls`)}, JSON.stringify({ slug, timeout, pid: process.pid, cwd: process.cwd(), env: process.env }) + '\\n');
  while (state().hold === slug) await new Promise(resolve => setTimeout(resolve, 20));
  let { exitCode = 0, stderr = '', print, ...result } = state();
  if (stderr) console.error(stderr);
  console.log(print ?? JSON.stringify({
    state: { 0: 'verified', 2: 'pending', 3: 'failed' }[exitCode],
    action: active ? 'publish' : 'remove',
    slug,
    page: '/p/<share>/' + slug + '/',
    revision: active ? page.match(/preview-revision" content="([^"]+)"/)[1] : null,
    pageSha256: active ? 'ab'.repeat(32) : null,
    assetCount: 2,
    checks: { page: 'passed', assets: 'passed' },
    problemCount: 0,
    problems: [],
    attempts: 1,
    seconds: 4,
    checkedAt: '2026-01-02T03:04:05.000Z',
    ...result,
  }));
  process.exit(exitCode);
}
let share = config.shares.findLast(item => item.demos.includes(slug) && (action === 'remove' || !item.revoked));
if (action === 'remove') {
  share.revoked = true;
} else {
  let app = 'apps/' + slug;
  fs.rmSync(app, { recursive: true, force: true });
  let page = '<!doctype html><head><title>' + title + '</title></head>';
  if (fs.existsSync(source + '/index.html')) {
    fs.cpSync(source, app, { recursive: true });
    page = fs.readFileSync(source + '/index.html', 'utf8');
  } else {
    fs.cpSync(source, app + '/images', { recursive: true });
  }
  fs.writeFileSync(app + '/index.html', page.replace('</head>', '<meta name="preview-revision" content="' + revision + '"></head>'));
  let registry = read('apps.registry.json');
  registry.demos = [...registry.demos.filter(demo => demo.slug !== slug), { slug, title }];
  write('apps.registry.json', registry);
  if (!share) {
    share = { token: 'token-' + Math.random().toString(36).slice(2, 12), demos: [slug], revoked: false };
    config.shares.push(share);
  }
}
write('shares.json', config);
let link = 'https://previews.example.com/p/' + share.token + '/' + slug + '/';
if (fs.existsSync('broken')) {
  console.error('the checks of the site failed for ' + link);
  process.exit(1);
}
console.log('Checked the site.');
console.log(link);
`;

const OLD_SHARE = {
  token: 'older-share-token',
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
  let bare = path.join(root, 'example/site.git');
  let checkout = path.join(root, 'site');
  let liveFile = path.join(root, 'live.json');
  let json = value => `${JSON.stringify(value, null, 2)}\n`;
  let setLive = value => fs.writeFileSync(liveFile, json(value));
  setLive({});
  fs.mkdirSync(checkout, { recursive: true });
  gitIn(root, ['init', '-q', '--bare', '-b', 'main', bare]);
  gitIn(checkout, ['init', '-q', '-b', 'main']);
  setIdentity(checkout);
  write(checkout, {
    '.gitignore': 'coverage/\n',
    'apps.registry.json': json({ demos: [{ slug: 'older', title: 'Older' }] }),
    'shares.json': json({ shares: [OLD_SHARE] }),
    'apps/older/index.html': '<!doctype html><head></head>older',
    'scripts/preview.mjs': previewScript(liveFile),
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

  // Someone else's push to main, with a trailer if one is given.
  function pushOther(files, trailer = null) {
    let other = fs.mkdtempSync(path.join(root, 'other-'));
    gitIn(root, ['clone', '-q', bare, other]);
    setIdentity(other);
    write(other, files);
    gitIn(other, ['add', '-A']);
    gitIn(other, ['commit', '-q', '-m', 'docs: change by someone else', ...(trailer ? ['-m', trailer] : [])]);
    gitIn(other, ['push', '-q', 'origin', 'main']);
  }

  // Each run of the live check: slug, timeout, process id, folder and environment.
  function liveCalls() {
    let file = `${liveFile}.calls`;
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  }

  return {
    bare,
    checkout,
    pushOther,
    setLive,
    liveCalls,
    read,
    show,
    commits: () => gitIn(bare, ['log', '--format=%s', 'main']).split('\n'),
    history: () => gitIn(bare, ['log', '--format=%B', 'main']),
    settings: {
      enabled: true,
      checkout,
      branch: 'main',
      command: ['node', 'scripts/preview.mjs'],
      paths: ['apps/{slug}/', 'apps.registry.json', 'shares.json'],
    },
  };
}
