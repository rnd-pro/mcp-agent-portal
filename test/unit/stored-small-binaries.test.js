// A small binary file in a tool result becomes a file of the card like a large one; short texts stay in the answer.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { resolveTaskScope, withRunAccess } from '../../src/node/google-workspace/task-scope.js';
import { storedToolResult } from '../../src/node/proxy/stored-tool-results.js';
import { _routeToolCall } from '../../src/node/server/web-server.js';
import { deliverablesFolder } from '../../src/node/workspace-lifecycle/deliverables.js';
import { RESULT_KINDS, resultsFolder } from '../../src/node/workspace-lifecycle/stored-results.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PLAIN = Buffer.from([1, 2, 254, 3, 0, 200, 7, 9, 11, 250, 0, 0, 91, 92, 33, 129, 180, 77]);
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const answerOf = value => ({
  content: [{
    type: 'text',
    text: JSON.stringify(value),
  }],
});

describe('small binary fields of a tool result', () => {
  let root;
  let folder;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stored-small-'));
    folder = resultsFolder(deliverablesFolder(root, 'shop', 'card-1'), root);
  });

  afterEach(() => {
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  function files() {
    let dir = path.join(folder.dir, RESULT_KINDS.TOOLS);
    return fs.existsSync(dir) ? fs.readdirSync(dir).map(name => path.join(dir, name)) : [];
  }

  it('give a small downloaded picture as a file with path, size, type and checksum', async () => {
    let value = {
      content: PNG.toString('base64'),
      id: 'example-picture-0001',
      mimeType: 'image/png',
      title: 'dot.png',
    };
    let result = await storedToolResult({
      ...answerOf(value),
      structuredContent: value,
    }, 'files_download', folder);
    let [file, ...others] = files();
    assert.ok(file?.endsWith('.png'));
    assert.deepEqual(others, []);
    assert.deepEqual(fs.readFileSync(file), PNG);
    let { content, ...rest } = JSON.parse(result.content[0].text);
    assert.equal(content, `[stored as file] ${file} (${PNG.length} bytes, image/png, sha256 ${sha256(PNG)})`);
    assert.deepEqual(rest, {
      id: value.id,
      mimeType: value.mimeType,
      title: value.title,
    });
    assert.ok(!JSON.stringify(result).includes(value.content));
  });

  it('arrive as a file at the calling run through the hub', async () => {
    let value = {
      content: PNG.toString('base64'),
      id: 'example-picture-0001',
      mimeType: 'image/png',
      title: 'dot.png',
    };
    let context = {
      verifiedSlug: 'engineer',
      verifiedScope: withRunAccess(resolveTaskScope({
        working: true,
        workItem: {
          id: 'card-1',
        },
      }), {
        tools: null,
        folders: [{
          path: folder.dir,
        }],
      }),
    };
    let proxy = {
      servers: new Map([['drive', {}]]),
      workflowBoardService: {
        resultsFolderOf: () => folder,
      },
      requestFromChild: async (server, method) => (method === 'tools/list' ? {
        tools: [{
          name: 'drive_download',
        }],
      } : answerOf(value)),
    };
    let result = await _routeToolCall(proxy, 'call_tool', {
      name: 'drive_download',
    }, {
      context,
    });
    assert.equal(files().length, 1);
    assert.deepEqual(fs.readFileSync(files()[0]), PNG);
    assert.ok(result.content[0].text.includes(files()[0]));
    assert.ok(!JSON.stringify(result).includes(value.content));
  });

  it('are the content fields of an object that describes a file', async () => {
    let base64 = PLAIN.toString('base64');
    let zip = Buffer.concat([Buffer.from('PK\x03\x04'), PLAIN]);
    let oldOffice = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), PLAIN]);
    let cases = [
      [{ content: base64, encoding: 'base64' }, PLAIN],
      [{ data: base64, mimeType: 'application/octet-stream' }, PLAIN],
      [{ content: Buffer.from('%PDF-1.7 x').toString('base64'), mimeType: 'application/pdf' }, Buffer.from('%PDF-1.7 x')],
      [{ content: zip.toString('base64'), mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, zip],
      [{ content: oldOffice.toString('base64'), mimeType: 'application/msword' }, oldOffice],
    ];
    for (let name of ['content', 'contents', 'data', 'body', 'blob', 'bytes', 'base64', 'base64Content']) {
      cases.push([{ [name]: PNG.toString('base64'), mimeType: 'image/png' }, PNG]);
    }
    for (let [value, bytes] of cases) {
      fs.rmSync(folder.dir, {
        recursive: true,
        force: true,
      });
      await storedToolResult(answerOf(value), 'files_get', folder);
      assert.equal(files().length, 1, JSON.stringify(value));
      assert.deepEqual(fs.readFileSync(files()[0]), bytes);
    }
  });

  it('are no other short texts, whatever they decode to', async () => {
    let hash = crypto.createHash('sha256').update('example').digest('base64');
    let page = zlib.gzipSync(JSON.stringify({ page: 2 })).toString('base64');
    let picture = PNG.toString('base64');
    let password = Buffer.from('example words').toString('base64');
    for (let value of [
      { nextPageToken: page, cursor: page, id: page },
      { nextPageToken: page, mimeType: 'application/octet-stream', encoding: 'base64' },
      { path: '/9j/photos/a' },
      { path: '/9j/photos/a', mimeType: 'image/jpeg' },
      { passwordBase64: password, secretBase64: password },
      { passwordBase64: password, mimeType: 'application/octet-stream' },
      { blobRef: 'refs/heads/feature/new/login', mimeType: 'application/octet-stream' },
      { content: 'QuarterlyReportFinalVersion2', mimeType: 'application/pdf' },
      { content: 'Approved', mimeType: 'application/pdf' },
      { content: 'Approved', mimeType: 'image/png', encoding: 'base64' },
      { content: PLAIN.toString('base64'), mimeType: 'application/vnd.ms-excel' },
      { content: PLAIN.toString('base64'), mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      { content: PLAIN.toString('base64'), mimeType: 'image/jpeg' },
      { content: PLAIN.toString('base64'), mimeType: 'image/gif' },
      { content: PLAIN.toString('base64'), mimeType: 'image/webp' },
      { content: PLAIN.toString('base64'), mimeType: 'application/zip' },
      { note: picture, blob: 'main' },
      { content: picture },
      { base64: picture },
      { data: hash, mimeType: 'text/plain' },
      { content: hash, mimeType: 'application/vnd.google-apps.document' },
      { data: sha256(PNG), mimeType: 'application/octet-stream' },
      { content: 'Approved', encoding: 'base64', state: 'Approved' },
      { mimeType: 'image/png', items: [picture], file: { content: picture } },
      [hash, picture, 'main'],
    ]) {
      let answer = answerOf(value);
      assert.equal(await storedToolResult(answer, 'files_get', folder), answer, JSON.stringify(value));
    }
    for (let text of [picture, page]) {
      let answer = {
        content: [{
          type: 'text',
          text,
        }],
      };
      assert.equal(await storedToolResult(answer, 'files_get', folder), answer);
    }
    assert.deepEqual(files(), []);
  });

  it('are strings below 1000 characters; longer ones count by their bytes in every field', async () => {
    let zip = length => Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(length - 4, 200)]);
    let short = answerOf({ note: zip(747).toString('base64') });
    assert.equal(await storedToolResult(short, 'files_get', folder), short);
    await storedToolResult(answerOf({ note: zip(750).toString('base64') }), 'files_get', folder);
    assert.deepEqual(fs.readFileSync(files()[0]), zip(750));
    let data = Buffer.alloc(750, 200).toString('base64');
    let result = await storedToolResult(answerOf({
      data,
      mimeType: 'application/octet-stream',
      note: data,
    }), 'files_get', folder);
    assert.ok(!result.content[0].text.includes(data));
  });

  it('get the type of a text when only the encoding is named', async () => {
    await storedToolResult(answerOf({
      content: Buffer.from('A short line.').toString('base64'),
      encoding: 'base64',
    }), 'files_get', folder);
    assert.ok(files()[0].endsWith('.txt'));
  });

  it('stay in the answer when they hold a secret', async () => {
    let secret = Buffer.from(`\u0001\u0002 key: ${['sk', 'a1'.repeat(16)].join('-')}\n`).toString('base64');
    let result = await storedToolResult(answerOf({ content: secret, encoding: 'base64' }), 'files_get', folder);
    assert.equal(JSON.parse(result.content[0].text).content, secret);
    assert.match(result.content.at(-1).text, /was not stored as a file: .*secret/);
    assert.deepEqual(files(), []);
  });
});
