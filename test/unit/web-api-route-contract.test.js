import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

let ROOT = path.resolve(import.meta.dirname, '..', '..');

function readSources(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { recursive: true })
    .filter((file) => String(file).endsWith('.js'))
    .map((file) => fs.readFileSync(path.join(ROOT, dir, String(file)), 'utf8'));
}

test('every literal API path the web client fetches has a server route', () => {
  let clientPaths = new Set();
  for (let source of readSources('web')) {
    for (let match of source.matchAll(/fetch\(\s*['"`](\/api\/[\w/-]+)/g)) clientPaths.add(match[1]);
  }
  assert.ok(clientPaths.size > 0);

  let serverSource = readSources('src/node/server').join('\n');
  let missing = [...clientPaths].filter((apiPath) => {
    return !new RegExp(`['"\`](GET|POST|PUT|PATCH|DELETE) ${apiPath}['"\`]`).test(serverSource);
  });
  assert.deepEqual(missing, []);
});
