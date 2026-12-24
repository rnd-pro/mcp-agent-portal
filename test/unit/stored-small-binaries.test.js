// A small binary file in a tool result becomes a file of the card like a large one; short texts stay in the answer.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { storedToolResult } from '../../src/node/proxy/stored-tool-results.js';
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

  it('count as binary by a known signature, or by what the object around them says', async () => {
    let base64 = PLAIN.toString('base64');
    for (let [value, bytes] of [
      [{ note: PNG.toString('base64') }, PNG],
      [{ data: base64, mimeType: 'application/octet-stream' }, PLAIN],
      [{ content: base64, encoding: 'base64' }, PLAIN],
      [{ fileBase64: base64 }, PLAIN],
      [{ blob: base64 }, PLAIN],
      [{ body: PLAIN.subarray(0, 4).toString('base64'), mimeType: 'application/zip' }, PLAIN.subarray(0, 4)],
    ]) {
      fs.rmSync(folder.dir, {
        recursive: true,
        force: true,
      });
      await storedToolResult(answerOf(value), 'files_get', folder);
      assert.equal(files().length, 1, JSON.stringify(value));
      assert.deepEqual(fs.readFileSync(files()[0]), bytes);
    }
  });

  it('leave short texts without such a sign as they are', async () => {
    let hash = crypto.createHash('sha256').update('example').digest('base64');
    for (let value of [
      { data: 'Approved', name: 'README', id: 'example-file-0001', state: 'done' },
      { data: hash, note: PLAIN.toString('base64') },
      { note: Buffer.from('A short line of text.').toString('base64') },
      { content: 'Approved', mimeType: 'application/pdf' },
      { content: 'quarterly_report_final_version_2', mimeType: 'application/pdf' },
      { content: hash, mimeType: 'text/plain' },
      { content: hash, mimeType: 'application/vnd.google-apps.document' },
      { md5Base64: crypto.createHash('md5').update('example').digest('base64'), sha256Base64: hash },
      { blobSha: hash, blobId: 'AbCdEfGhIjKlMnOpQrStUvWx', bytesToken: hash },
      { blob: 'main', bytes: 'none', isBase64: 'true' },
      { data: sha256(PNG), mimeType: 'application/octet-stream' },
      [hash, 'main', 'Approved'],
    ]) {
      let answer = answerOf(value);
      assert.equal(await storedToolResult(answer, 'files_get', folder), answer, JSON.stringify(value));
    }
    assert.deepEqual(files(), []);
  });

  it('stay in the answer when they hold a secret', async () => {
    let secret = Buffer.from(`\u0001\u0002 key: ${['sk', 'a1'.repeat(16)].join('-')}\n`).toString('base64');
    let result = await storedToolResult(answerOf({ fileBase64: secret }), 'files_get', folder);
    assert.equal(JSON.parse(result.content[0].text).fileBase64, secret);
    assert.match(result.content.at(-1).text, /was not stored as a file: .*secret/);
    assert.deepEqual(files(), []);
  });
});
