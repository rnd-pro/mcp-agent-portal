import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createAgentServer } from '../../src/node/google-workspace/agent-servers.js';
import { createMcpClient } from '../../src/node/google-workspace/mcp-client.js';
import { resolveTaskScope, withRunAccess } from '../../src/node/google-workspace/task-scope.js';
import { callerResultsFolder, INLINE_TEXT, storedToolResult } from '../../src/node/proxy/stored-tool-results.js';
import { _routeToolCall } from '../../src/node/server/web-server.js';
import { deliverablesFolder } from '../../src/node/workspace-lifecycle/deliverables.js';
import { pruneToolResults, RESULT_KINDS, resultsFolder, storeResult } from '../../src/node/workspace-lifecycle/stored-results.js';

const MB = 1024 * 1024;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const textResult = text => ({
  content: [{
    type: 'text',
    text,
  }],
});

function scopeOf({ working, workItemId, folders = [] }) {
  return withRunAccess(resolveTaskScope({
    working,
    workItem: workItemId ? { id: workItemId } : null,
  }), {
    tools: null,
    folders,
  });
}

describe('large and binary tool results', () => {
  let root;
  let folder;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stored-results-'));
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
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  }

  function read(name) {
    return fs.readFileSync(path.join(folder.dir, RESULT_KINDS.TOOLS, name));
  }

  it('leave a short answer, and the answer of a caller without a card, as they are', async () => {
    let short = textResult('{"id": 12345678901234567890}');
    assert.equal(await storedToolResult(short, 'notes_read', folder), short);
    let long = textResult('word '.repeat(INLINE_TEXT));
    assert.equal(await storedToolResult(long, 'notes_read', null), long);
    assert.deepEqual(files(), []);
  });

  it('give the agent path, size, type and checksum in place of a long text', async () => {
    let text = 'A line of the log.\n'.repeat(5000);
    let result = await storedToolResult(textResult(text), 'logs_read', folder);
    let [name] = files();
    assert.equal(name, `logs_read-${sha256(text).slice(0, 12)}.txt`);
    assert.equal(read(name).toString(), text);
    let answer = result.content[0].text;
    for (let part of [path.join(folder.dir, RESULT_KINDS.TOOLS, name), `${text.length} bytes`, 'text/plain', sha256(text)]) {
      assert.ok(answer.includes(part), part);
    }
    assert.ok(JSON.stringify(result).length < 4000);
    assert.equal(fs.statSync(path.join(folder.dir, RESULT_KINDS.TOOLS, name)).mode & 0o077, 0);
  });

  it('take a binary field and long fields out of a JSON answer and leave the rest readable', async () => {
    let pdf = crypto.randomBytes(3000);
    let body = 'Paragraph.\n'.repeat(6000);
    let value = {
      title: 'Brief',
      mimeType: 'application/pdf',
      content: pdf.toString('base64'),
      notes: body,
    };
    let result = await storedToolResult({
      ...textResult(JSON.stringify(value)),
      structuredContent: value,
    }, 'files_get', folder);
    assert.equal(files().length, 2, 'the same content in both parts of the answer is one file');
    let answer = JSON.parse(result.content[0].text);
    assert.equal(answer.title, 'Brief');
    assert.deepEqual(result.structuredContent, answer);
    assert.deepEqual(read(files().find(name => name.endsWith('.pdf'))), pdf);
    assert.equal(read(files().find(name => name.endsWith('.txt'))).toString(), body);
  });

  it('store a long list whole, one field per line', async () => {
    let value = Array.from({ length: 3000 }, (item, id) => ({
      id,
      title: `Row ${id}`,
    }));
    await storedToolResult(textResult(JSON.stringify(value)), 'rows_list', folder);
    let text = read(files()[0]).toString();
    assert.deepEqual(JSON.parse(text), value);
    assert.ok(text.split('\n').every(line => line.length < 100));
  });

  it('keep a small image in the answer and store a large one', async () => {
    let image = size => ({
      content: [{
        type: 'image',
        mimeType: 'image/png',
        data: Buffer.alloc(size, 7).toString('base64'),
      }],
    });
    let small = image(1000);
    assert.equal(await storedToolResult(small, 'screen', folder), small);
    let large = await storedToolResult(image(2 * MB), 'screen', folder);
    assert.equal(large.content[0].type, 'text');
    assert.match(files()[0], /^screen-.*\.png$/);
  });

  it('never let the name of a tool or a type choose the place', async () => {
    await storedToolResult({
      content: [{
        type: 'resource',
        resource: {
          mimeType: '../../../escape/x',
          blob: Buffer.alloc(2000).toString('base64'),
        },
      }],
    }, '../../../outside', folder);
    assert.match(files()[0], /^_outside-[0-9a-f]{12}\.bin$/);
    await assert.rejects(storeResult(folder, {
      kind: RESULT_KINDS.TOOLS,
      name: () => '../../outside.txt',
      type: 'text/plain',
      bytes: Buffer.from('x'),
    }), /not a file name/);
  });

  describe('that cannot be stored stay in the answer, with the reason', () => {
    let text = 'A line of the log.\n'.repeat(5000);

    async function staysBecause(reason, content = text) {
      let result = await storedToolResult(textResult(content), 'logs_read', folder);
      assert.equal(result.content[0].text, content);
      assert.match(result.content[1].text, reason);
    }

    it('on a full disk, without a partial file left', async (t) => {
      t.mock.method(fs.promises, 'writeFile', async (target) => {
        fs.writeFileSync(target, 'part');
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      });
      await staysBecause(/the disk is full/);
      assert.deepEqual(files(), []);
    });

    it('when the projects root is gone', async () => {
      fs.rmSync(root, {
        recursive: true,
      });
      await staysBecause(/cannot be used \(ENOENT\)/);
      assert.equal(fs.existsSync(root), false);
    });

    it('when a folder on the way is a link that leaves the artifacts', async () => {
      let outside = fs.mkdtempSync(path.join(os.tmpdir(), 'stored-outside-'));
      try {
        for (let link of [path.dirname(folder.dir), folder.dir, path.join(folder.dir, RESULT_KINDS.TOOLS)]) {
          fs.rmSync(path.dirname(folder.dir), {
            recursive: true,
            force: true,
          });
          fs.mkdirSync(path.dirname(link), {
            recursive: true,
          });
          fs.symlinkSync(outside, link);
          await staysBecause(/is a link/);
        }
        assert.deepEqual(fs.readdirSync(outside), []);
      } finally {
        fs.rmSync(outside, {
          recursive: true,
        });
      }
    });

    it('when it holds a secret', async () => {
      await staysBecause(/contains a secret/, `${text}key: ${['sk', 'a1'.repeat(16)].join('-')}\n`);
      assert.deepEqual(files(), []);
    });

    it('when the file system does not answer', async (t) => {
      t.mock.method(fs.promises, 'writeFile', () => new Promise(() => {}));
      await assert.rejects(storeResult(folder, {
        kind: RESULT_KINDS.TOOLS,
        name: hash => hash,
        type: 'text/plain',
        bytes: Buffer.from(text),
      }, 50), /does not answer/);
    });
  });

  it('replace a link planted under the name of a file instead of writing through it', async () => {
    let text = 'A line of the log.\n'.repeat(5000);
    let target = path.join(folder.dir, RESULT_KINDS.TOOLS, `logs_read-${sha256(text).slice(0, 12)}.txt`);
    let victim = path.join(root, 'victim.txt');
    fs.writeFileSync(victim, text);
    fs.mkdirSync(path.dirname(target), {
      recursive: true,
    });
    fs.symlinkSync(victim, target);
    await storedToolResult(textResult(text), 'logs_read', folder);
    assert.equal(fs.lstatSync(target).isFile(), true);
    fs.appendFileSync(target, 'changed by a run');
    await storedToolResult(textResult(text), 'logs_read', folder);
    assert.equal(fs.readFileSync(target, 'utf8'), text, 'a changed file is written again');
    assert.equal(fs.readFileSync(victim, 'utf8'), text);
  });

  it('that arrive at the same time are both complete', async () => {
    let texts = ['one\n', 'two\n', 'one\n'].map(line => line.repeat(20_000));
    await Promise.all(texts.map(text => storedToolResult(textResult(text), 'logs_read', folder)));
    assert.deepEqual(files().map(name => sha256(read(name))).sort(), [...new Set(texts.map(sha256))].sort());
  });

  it('are removed 30 days after the card was finished; every other card, reports and delivered files stay', async (t) => {
    t.mock.method(console, 'error', () => {});
    let now = Date.now();
    let project = path.dirname(folder.dir);
    let daysAgo = days => now - days * 24 * 60 * 60 * 1000;
    let place = (...parts) => {
      let file = path.join(project, ...parts);
      fs.mkdirSync(path.dirname(file), {
        recursive: true,
      });
      fs.writeFileSync(file, 'x');
      fs.utimesSync(file, daysAgo(400) / 1000, daysAgo(400) / 1000);
      return file;
    };
    let states = {
      'finished+results': () => daysAgo(31),
      'recent+results': () => daysAgo(29),
      'paused+results': () => null,
      'unknown+results': () => undefined,
      'unreadable+results': () => {
        throw new Error('state is not readable');
      },
    };
    let asked = [];
    let tools = Object.fromEntries(Object.keys(states).map(name => [name, place(name, 'tools', 'old.txt')]));
    let kept = [
      place('finished+results', 'reports', 'execute-run-1.md'),
      place('finished', 'tools', 'delivered.txt'),
    ];
    await pruneToolResults(project, (name) => {
      asked.push(name);
      return states[name]();
    }, now);
    assert.deepEqual(Object.keys(tools).filter(name => !fs.existsSync(tools[name])), ['finished+results']);
    assert.ok(kept.every(file => fs.existsSync(file)));
    assert.deepEqual(asked.sort(), Object.keys(states).sort());
  });

  it('above the limit of the Portal are refused by name, with the limit and the handoff', async () => {
    let result = await storedToolResult({
      content: [{
        type: 'resource',
        resource: {
          mimeType: 'video/mp4',
          blob: Buffer.alloc(65 * MB).toString('base64'),
        },
      }],
    }, 'files_get', folder);
    assert.match(result.content[0].text, /^\[Too large\].*refused by the Portal.*64 MB.*readFolders/);
    assert.deepEqual(files(), []);
  });

  it('go only to the card of a working run that may read the folder', async () => {
    let context = scope => ({
      verifiedSlug: 'engineer',
      verifiedScope: scope,
    });
    let folderOf = id => (id === 'card-1' ? folder : resultsFolder(deliverablesFolder(root, 'shop', id), root));
    let folders = [{
      path: folder.dir,
    }];
    let own = scopeOf({ working: true, workItemId: 'card-1', folders });
    assert.equal(callerResultsFolder(context(own), folderOf), folder);
    for (let [name, scope] of Object.entries({
      'another card': scopeOf({ working: true, workItemId: 'card-2', folders }),
      'an audit or MAIN': scopeOf({ working: false, workItemId: 'card-1', folders }),
      'no card': scopeOf({ working: true, workItemId: null, folders }),
      'no leave to read it': scopeOf({ working: true, workItemId: 'card-1' }),
    })) assert.equal(callerResultsFolder(context(scope), folderOf), null, name);
    assert.equal(callerResultsFolder({ verifiedScope: own }, folderOf), null, 'an unverified caller');
    let proxy = {
      servers: new Map([['notes', {}]]),
      workflowBoardService: {
        resultsFolderOf: folderOf,
      },
      requestFromChild: async (server, method) => (method === 'tools/list' ? {
        tools: [{
          name: 'notes_read',
        }],
      } : textResult('word '.repeat(INLINE_TEXT))),
    };
    let call = scope => _routeToolCall(proxy, 'call_tool', {
      name: 'notes_read',
    }, {
      context: context(scope),
    });
    assert.match((await call(own)).content[0].text, /^\[stored as file\]/);
    assert.equal((await call(scopeOf({ working: false, workItemId: 'card-1', folders }))).content[0].text.length, 5 * INLINE_TEXT);
  });
});

describe('a Google file above a limit', () => {
  let server;
  let answer;

  beforeEach(async () => {
    server = http.createServer(async (req, res) => {
      let body = '';
      for await (let piece of req) body += piece;
      let message = JSON.parse(body);
      let { status = 200, result = {}, raw } = message.method === 'tools/call' ? answer : {};
      res.writeHead(status, {
        'content-type': 'application/json',
      });
      res.end(raw ?? JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result,
      }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(() => new Promise(resolve => server.close(resolve)));

  function download() {
    let client = createMcpClient({
      url: `http://127.0.0.1:${server.address().port}/mcp`,
      getAccessToken: async () => 'stand-in',
    });
    return createAgentServer({
      client: () => client,
    }, 'drive').request('tools/call', {
      name: 'google_drive_download_file_content',
      arguments: {
        fileId: 'example-file-id-0001',
      },
    });
  }

  it('names the Google API for an export, the connector for its own limit, and the limit they state', async () => {
    for (let [given, component, limit] of [
      [{ status: 403, raw: '{"error":{"errors":[{"reason":"exportSizeLimitExceeded"}],"message":"This file is too large to be exported."}}' }, /the Google API \(export/, /Limit: 10 MB/],
      [{ result: { ...textResult('Response exceeds maximum size of 25 MB.'), isError: true } }, /the Google Workspace connector/, /Limit: 25 MB/],
      [{ status: 413, raw: 'no' }, /the Google Workspace connector/, /Limit: not stated/],
    ]) {
      answer = given;
      let result = await download();
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.refused, 'too_large');
      for (let pattern of [component, limit, /example-file-id-0001/, /readFolders/]) assert.match(result.content[0].text, pattern);
    }
  });

  it('leaves every other refusal as it is', async () => {
    answer = {
      result: {
        ...textResult('File not found.'),
        isError: true,
      },
    };
    assert.deepEqual(await download(), answer.result);
  });

  it('passes an ordinary file above 10 MB: this path has no such limit of its own', async () => {
    let root = fs.mkdtempSync(path.join(os.tmpdir(), 'stored-download-'));
    try {
      let bytes = crypto.randomBytes(12 * MB);
      answer = {
        result: textResult(JSON.stringify({
          id: 'example-file-id-0001',
          mimeType: 'application/zip',
          content: bytes.toString('base64'),
        })),
      };
      let result = await storedToolResult(await download(), 'google_drive_download_file_content', resultsFolder(deliverablesFolder(root, 'shop', 'card-1'), root));
      let stored = /\[stored as file\] (\S+) \((\d+) bytes, application\/zip, sha256 ([0-9a-f]{64})\)/.exec(JSON.parse(result.content[0].text).content);
      assert.equal(Number(stored[2]), bytes.length);
      assert.equal(stored[3], sha256(bytes));
      assert.deepEqual(fs.readFileSync(stored[1]), bytes);
    } finally {
      fs.rmSync(root, {
        recursive: true,
      });
    }
  });
});
