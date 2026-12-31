import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

const DIR = process.env.PORTAL_FIXTURE_RELEASE_DIR;
if (!DIR) throw new Error('PORTAL_FIXTURE_RELEASE_DIR is required for the desktop release fixture.');

const REPO = '/rnd-pro/mcp-agent-portal';
const API_REPO = '/repos/rnd-pro/mcp-agent-portal';
const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ASSETS = new Set(['candidate.json', 'candidate.sig', 'candidate.zip']);
const original = globalThis.fetch;

/** @param {unknown} body @param {number} [status] */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** @param {string} name */
function fileIn(name) {
  return path.join(DIR, name);
}

globalThis.fetch = async (input, init) => {
  let url = new URL(String(input instanceof Request ? input.url : input));
  if (LOCAL.has(url.hostname)) return original(input, init);
  if (url.hostname === 'api.github.com' && url.pathname === `${API_REPO}/releases`) {
    return json(JSON.parse(fs.readFileSync(fileIn('releases.json'), 'utf8')));
  }
  if (url.hostname === 'api.github.com' && url.pathname.startsWith(`${API_REPO}/compare/`)) {
    let sha = url.pathname.slice(`${API_REPO}/compare/`.length).split('...')[0];
    let manifest = JSON.parse(fs.readFileSync(fileIn('candidate.json'), 'utf8'));
    if (sha === manifest.commit) return json({ status: 'ahead', base_commit: { sha } });
    return json({ message: 'Not Found' }, 404);
  }
  if (url.hostname === 'github.com' && url.pathname.startsWith(`${REPO}/releases/download/development-`)) {
    let name = url.pathname.split('/').pop();
    if (!ASSETS.has(name)) return new Response('', { status: 404 });
    return new Response(Readable.toWeb(fs.createReadStream(fileIn(name))), { status: 200 });
  }
  throw new Error(`Fixture blocked a request to ${url.hostname}`);
};
