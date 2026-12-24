import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createAgentServer } from '../../src/node/google-workspace/agent-servers.js';
import { createMcpClient } from '../../src/node/google-workspace/mcp-client.js';
import { sizeRefusal } from '../../src/node/google-workspace/size-refusals.js';
import { resolveTaskScope, withRunAccess } from '../../src/node/google-workspace/task-scope.js';
import { callerResultsFolder, INLINE_TEXT, storedToolResult } from '../../src/node/proxy/stored-tool-results.js';
import { _callerTools, _routeToolCall } from '../../src/node/server/web-server.js';
import { deliverablesFolder } from '../../src/node/workspace-lifecycle/deliverables.js';
import { pruneToolResults, RESULT_KINDS, resultsFolder, storeResult } from '../../src/node/workspace-lifecycle/stored-results.js';

const MB = 1024 * 1024;
const LONGEST_REPEAT = 4000;
const DAY = 24 * 60 * 60 * 1000;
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
    assert.equal('structuredContent' in result, false, 'it only repeats the text');
    assert.deepEqual(read(files().find(name => name.endsWith('.pdf'))), pdf);
    assert.equal(read(files().find(name => name.endsWith('.txt'))).toString(), body);
  });

  it('store a long JSON text byte for byte', async () => {
    let row = '{ "id": 12345678901234567891, "price": 1.50, "title": "caf\\u00e9", "id": 2 }';
    let text = `[${Array(1000).fill(row).join(', ')}]`;
    await storedToolResult(textResult(text), 'rows_list', folder);
    assert.equal(read(files()[0]).toString(), text);
  });

  it('change nothing but the stored fields of a JSON text, however they are escaped', async () => {
    let pdf = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(2995, 255)]);
    let body = 'A caf\u00e9 "quoted" \\ line.\n'.repeat(3000);
    let escaped = JSON.stringify(body).replaceAll('\u00e9', '\\u00e9');
    let around = (content, notes) => `{ "id": 12345678901234567891,  "price": 1.50, "id": 12345678901234567892, "note": "caf\\u00e9",\n"content": ${content}, "notes": ${notes}, "last": 1E400 }`;
    let result = await storedToolResult(textResult(around(JSON.stringify(pdf.toString('base64')).replaceAll('/', '\\/'), escaped)), 'files_get', folder);
    let answer = result.content[0].text;
    let { content, notes } = JSON.parse(answer);
    assert.equal(answer, around(JSON.stringify(content), JSON.stringify(notes)));
    assert.deepEqual(read(files().find(name => name.endsWith('.pdf'))), pdf);
    assert.equal(read(files().find(name => name.endsWith('.txt'))).toString(), body);
  });

  it('store a JSON text whole when its short fields alone are too long, and name its binary fields', async () => {
    let value = {
      base64: crypto.randomBytes(3000).toString('base64'),
      rows: Array.from({ length: 5000 }, (item, id) => `Row ${id}`),
    };
    let text = JSON.stringify(value);
    let result = await storedToolResult(textResult(text), 'rows_list', folder);
    assert.equal(read(files().find(name => name.endsWith('.json'))).toString(), text);
    assert.ok(result.content[0].text.includes(files().find(name => name.endsWith('.bin'))));
    assert.ok(result.content[0].text.length < 4000);
  });

  describe('keep the limit for the whole answer', () => {
    let texts = lengths => lengths.map((length, index) => ({
      type: 'text',
      text: `${index} ${'word '.repeat(length / 5)}`.slice(0, length),
    }));
    let stored = item => item.text.startsWith('[stored as file]');

    it('by storing the largest texts first until the rest fits', async () => {
      let content = texts([15_000, 30_000, 10_000, 20_000]);
      let result = await storedToolResult({
        content,
      }, 'logs_read', folder);
      assert.deepEqual(result.content.slice(0, 4).map(stored), [false, true, false, true]);
      assert.deepEqual([result.content[0], result.content[2]], [content[0], content[2]]);
      let fits = {
        content: texts([20_000, 20_000]),
      };
      assert.equal(await storedToolResult(fits, 'logs_read', folder), fits);
    });

    it('by storing JSON texts whole that are each under it', async () => {
      let rows = name => JSON.stringify(Array.from({ length: 1000 }, (item, id) => `${name} ${id} of the list`));
      let result = await storedToolResult({
        content: ['first', 'second', 'third'].map(name => ({
          type: 'text',
          text: rows(name),
        })),
      }, 'rows_list', folder);
      assert.equal(result.content.slice(0, 3).filter(stored).length, 2);
      assert.ok(JSON.stringify(result).length < INLINE_TEXT);
    });

    it('by one file for many short texts', async () => {
      let content = texts(Array(300).fill(500));
      let result = await storedToolResult({
        content,
      }, 'logs_read', folder);
      assert.equal(result.content.length, 2);
      let all = read(files()[0]).toString();
      assert.ok(content.every(item => all.includes(item.text)));
    });

    it('without a structured content that says a stored text again', async () => {
      let text = 'word '.repeat(6000);
      let list = Array.from({ length: 1500 }, (item, id) => `Row ${id} of it`);
      for (let [name, given] of Object.entries({
        'in one field': {
          ...textResult(text),
          structuredContent: {
            result: text,
          },
        },
        'in one field of several': {
          content: texts([25_000, 25_000]).concat(textResult(text).content),
          structuredContent: {
            result: text,
            count: 1,
          },
        },
        'as a value': {
          content: texts([15_000]).concat(textResult(JSON.stringify(list, null, 8)).content),
          structuredContent: {
            rows: list,
            count: 1500,
          },
        },
      })) {
        let result = await storedToolResult(given, 'logs_read', folder);
        assert.ok(JSON.stringify(result.structuredContent ?? '').length < LONGEST_REPEAT, name);
        assert.ok(JSON.stringify(result).length < INLINE_TEXT + 2000, name);
      }
    });
  });

  it('find base64 with line breaks and URL-safe base64, and no ordinary text', async () => {
    let bytes = Buffer.concat([Buffer.from('%PDF-'), crypto.randomBytes(2996)]);
    let base64 = bytes.toString('base64');
    for (let text of [base64.replace(/.{76}/g, '$&\r\n'), base64.replace(/.{64}/g, '$&\n'), bytes.toString('base64url')]) {
      fs.rmSync(folder.dir, {
        recursive: true,
        force: true,
      });
      await storedToolResult(textResult(JSON.stringify({
        content: text,
      })), 'files_get', folder);
      assert.deepEqual(read(files()[0]), bytes);
    }
    let hashes = (kind, encoding) => Array.from({ length: 20 }, (item, id) => crypto.createHash(kind).update(`${id}`).digest(encoding)).join('\n');
    for (let text of ['name\n'.repeat(400), '-'.repeat(2000), 'Q'.repeat(2000), 'a_long_name_'.repeat(200), 'a1b2c3d4'.repeat(200), 'SOME_LONG_NAME_v2_'.repeat(80),
      'src/node/File1/'.repeat(80), hashes('sha512', 'base64'), hashes('sha384', 'base64'), hashes('sha384', 'base64url')]) {
      for (let result of [text, JSON.stringify({ content: text }), JSON.stringify({ content: text, mimeType: 'text/plain' }), JSON.stringify([text])].map(textResult)) {
        assert.equal(await storedToolResult(result, 'files_get', folder), result, result.content[0].text.slice(0, 60));
      }
    }
  });

  it('find base64 by what its object says or by what it decodes to', async () => {
    let random = crypto.randomBytes(3000);
    let text = Buffer.from('Une ligne du caf\u00e9.\n'.repeat(100));
    let gzip = Buffer.concat([Buffer.from([0x1f, 0x8b, 8]), random]);
    for (let [bytes, value, extension] of [
      [random, data => ({ data, mimeType: 'application/zip' }), 'zip'],
      [random, content => ({ content, encoding: 'base64' }), 'bin'],
      [random, fileBase64 => ({ fileBase64 }), 'bin'],
      [text, content => ({ content, mimeType: 'text/markdown' }), 'md'],
      [text, note => ({ note }), 'txt'],
      [gzip, note => ({ note }), 'bin'],
    ]) {
      fs.rmSync(folder.dir, {
        recursive: true,
        force: true,
      });
      await storedToolResult(textResult(JSON.stringify(value(bytes.toString('base64')))), 'files_get', folder);
      assert.equal(files().length, 1);
      assert.ok(files()[0].endsWith(`.${extension}`), files()[0]);
      assert.deepEqual(read(files()[0]), bytes);
    }
    let elsewhere = textResult(JSON.stringify({
      mimeType: 'application/zip',
      note: random.toString('base64'),
    }));
    assert.equal(await storedToolResult(elsewhere, 'files_get', folder), elsewhere);
  });

  describe('never store a secret that an escape hides', () => {
    // Put together here, so that no scanner takes this file for one with a secret.
    let filler = 'word '.repeat(INLINE_TEXT / 4);
    let token = ['gh', 'p_', 'x1'.repeat(12)].join('');
    let awsKey = ['AK', 'IA', 'X1'.repeat(8)].join('');
    let cases = {
      'a line break before a token': `x\\n${token}`,
      'a tab before a token': `x\\t${token}`,
      'a line break before a cloud key': `x\\n${awsKey}`,
      'an assignment in quotes on its own line': `x\\n${['PASS', 'WORD'].join('')}=\\"${'fake-1'.repeat(2)}\\"\\n`,
      'a first letter as a code': `x \\u0067${token.slice(1)}`,
      'JSON inside a string': `{\\"a\\":\\"x\\\\n${token}\\"}`,
      'JSON inside a string of JSON inside a string': `x\\\\\\\\n${token}`,
    };

    for (let [name, hidden] of Object.entries(cases)) {
      it(name, async () => {
        for (let text of [`{"rows":"${filler}","note":"${hidden}"}`, `{"rows":${JSON.stringify(Array(9000).fill('row'))},"note":"${hidden}"}`, `{"${hidden}":1,"rows":${JSON.stringify(Array(9000).fill('row'))}}`]) {
          JSON.parse(text);
          await storedToolResult(textResult(text), 'rows_list', folder);
          assert.ok(files().every(file => !file.endsWith('.json')));
        }
        let parts = Array(300).fill(JSON.stringify(Array(50).fill('row')));
        let result = await storedToolResult({
          content: [...parts, `{"note":"${hidden}"}`].map(text => ({
            type: 'text',
            text,
          })),
        }, 'rows_list', folder);
        assert.match(result.content.at(-1).text, /contains a secret/, 'joined parts');
        assert.ok(files().every(file => !read(file).includes('note')));
        await assert.rejects(storeResult(folder, {
          kind: RESULT_KINDS.TOOLS,
          name: hash => hash,
          type: 'text/plain',
          bytes: Buffer.from(`"${hidden}"`),
        }), /contains a secret/);
      });
    }
  });

  it('leave a key alone that reads like a stored text', async () => {
    let text = 'word '.repeat(4500);
    let result = await storedToolResult(textResult(JSON.stringify({
      [text]: 1,
      note: text,
    })), 'rows_list', folder);
    let value = JSON.parse(result.content[0].text);
    assert.equal(value[text], 1);
    assert.match(value.note, /^\[stored as file\]/);
  });

  describe('never store base64 without a sign that holds a secret', () => {
    let token = ['gh', 'p_', 'x1'.repeat(12)].join('');
    let line = 'Une ligne du caf\u00e9.\n'.repeat(200);
    let contents = {
      'in binary data': Buffer.concat([crypto.randomBytes(3000), Buffer.from(`key: ${token}`), crypto.randomBytes(3000)]),
      'in a UTF-16 text': Buffer.from(`\ufeff${line}key: ${token}\n${line}`, 'utf16le'),
      'in a Latin-1 text': Buffer.from(`${line}key: ${token}\n${line}`, 'latin1'),
    };
    let texts = parts => ({
      content: parts.map(text => ({
        type: 'text',
        text,
      })),
    });
    let short = Array.from({ length: 30 }, (item, id) => `${id} ${'word '.repeat(600)}`);
    let ways = {
      'a small answer': data => texts([JSON.stringify({
        note: data,
      })]),
      'JSON with many short fields': data => texts([JSON.stringify({
        note: data,
        rows: Array(9000).fill('row'),
      })]),
      'one large text': (data, bytes) => texts([Buffer.concat(Array(6).fill(bytes)).toString('base64')]),
      'beside many parts': data => texts([data, ...short]),
    };

    for (let [name, bytes] of Object.entries(contents)) {
      for (let [way, given] of Object.entries(ways)) {
        it(`${name}: ${way}`, async () => {
          let data = bytes.toString('base64');
          let answer = given(data, bytes);
          let result = await storedToolResult(answer, 'files_get', folder);
          assert.deepEqual(result.content[0], answer.content[0]);
          assert.ok(files().every(file => !read(file).includes(data.slice(0, 400))));
          if (way === 'a small answer') assert.equal(result, answer);
          else assert.match(result.content.at(-1).text, /contains a secret/);
        });
      }
    }

    let refused = async (text, name) => {
      for (let kind of Object.values(RESULT_KINDS)) {
        await assert.rejects(storeResult(folder, {
          kind,
          name: hash => hash,
          type: 'text/plain',
          bytes: Buffer.from(text),
        }), /contains a secret/, name);
      }
    };

    it('behind other characters of base64', async () => {
      let data = contents['in binary data'].toString('base64');
      for (let prefix of ['id ab-', 'id abcde', 'a%0A', 'file_', 'a\nbc']) {
        await refused(`${prefix}${data}`, prefix);
        let answer = ways['JSON with many short fields'](`${prefix}${data}`);
        let result = await storedToolResult(answer, 'files_get', folder);
        assert.deepEqual(result.content[0], answer.content[0], prefix);
        assert.match(result.content.at(-1).text, /contains a secret/, prefix);
        assert.deepEqual(files(), [], prefix);
      }
    });

    it('from 1000 characters', async () => {
      let data = Buffer.concat([Buffer.alloc(300, 255), Buffer.from(`key: ${token} `), Buffer.alloc(750, 255)]).toString('base64');
      await refused(`"${data.slice(0, 1000)}"`, '1000');
      await storeResult(folder, {
        kind: RESULT_KINDS.TOOLS,
        name: hash => hash,
        type: 'text/plain',
        bytes: Buffer.from(`"${data.slice(0, 990)}"`),
      });
    });

    it('in any form a file can hold it', async () => {
      let data = Buffer.concat([crypto.randomBytes(300_000), Buffer.from(`key: ${token}`), crypto.randomBytes(300_000)]).toString('base64');
      let lines = data.replace(/.{76}/g, '$&\r\n');
      for (let [name, text] of Object.entries({
        'over several pieces': data,
        'at another place of the pieces': `"${data}"`,
        'in lines': lines,
        'in lines of a JSON text': JSON.stringify(lines),
        'behind an ordinary line': `: names\n${contents['in binary data'].toString('base64').replace(/.{76}/g, '$&\n')}`,
        'URL-safe': data.replaceAll('+', '-').replaceAll('/', '_'),
        'with escaped slashes': JSON.stringify(data).replaceAll('/', '\\/').replaceAll('+', '\\u002b'),
      })) {
        await refused(text, name);
      }
    });
  });

  it('keep a part that cannot be stored out of the file for the others', async () => {
    let secret = Buffer.from(`${'A line.\n'.repeat(200)}key: ${['sk', 'a1'.repeat(16)].join('-')}\n`).toString('base64');
    let short = Array.from({ length: 300 }, (item, id) => `${id} ${'word '.repeat(100)}`);
    for (let kept of [secret, JSON.stringify({
      content: secret,
    })]) {
      let result = await storedToolResult({
        content: [...short, kept].map(text => ({
          type: 'text',
          text,
        })),
      }, 'logs_read', folder);
      assert.equal(result.content.length, 3);
      assert.equal(result.content[1].text, kept);
      assert.ok(files().every(file => !read(file).includes(secret)));
    }
  });

  it('write one file for very many long parts, with the address of each resource', async () => {
    let content = Array.from({ length: 200 }, (item, id) => ({
      type: 'resource',
      resource: {
        uri: `notes://example/${id}`,
        text: `${id} ${'word '.repeat(1000)}`,
      },
    }));
    let result = await storedToolResult({
      content,
    }, 'logs_read', folder);
    assert.equal(files().length, 1);
    assert.equal(result.content.length, 2);
    assert.equal(read(files()[0]).toString(), content.map(({ resource }) => `${resource.uri}\n${resource.text}`).join('\n\n'));
  });

  it('never store the base64 of a file that holds a secret', async () => {
    let secret = Buffer.from(`${'A line.\n'.repeat(5000)}key: ${['sk', 'a1'.repeat(16)].join('-')}\n`).toString('base64');
    let text = JSON.stringify({
      content: secret,
    });
    let result = await storedToolResult(textResult(text), 'files_get', folder);
    assert.equal(result.content[0].text, text);
    assert.match(result.content[1].text, /contains a secret/);
    assert.deepEqual(files(), []);
  });

  it('lie in folders of the owner alone; the folders above have the usual mode', async () => {
    let mode = dir => fs.statSync(dir).mode & 0o777;
    let usual = path.join(root, 'usual');
    fs.mkdirSync(usual);
    await storedToolResult(textResult('word '.repeat(INLINE_TEXT)), 'logs_read', folder);
    assert.deepEqual([path.dirname(folder.dir), folder.dir, path.join(folder.dir, 'tools')].map(mode), [mode(usual), 0o700, 0o700]);
    fs.chmodSync(folder.dir, 0o750);
    await storedToolResult(textResult('other '.repeat(INLINE_TEXT)), 'logs_read', folder);
    assert.equal(mode(folder.dir), 0o750, 'an existing folder');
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
    let daysAgo = days => now - days * DAY;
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
      'zero+results': () => 0,
      'negative+results': () => -1,
      'future+results': () => now + 90 * DAY,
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
    await pruneToolResults({
      ...folder,
      finishedAt: (name) => {
        asked.push(name);
        return states[name]();
      },
    }, now);
    assert.deepEqual(Object.keys(tools).filter(name => !fs.existsSync(tools[name])), ['finished+results']);
    assert.ok(kept.every(file => fs.existsSync(file)));
    assert.deepEqual(asked.sort(), Object.keys(states).sort());
  });

  it('are not removed behind a folder that became a link during the cleanup', async (t) => {
    t.mock.method(console, 'error', () => {});
    let project = path.dirname(folder.dir);
    let outside = path.join(root, 'outside');
    for (let replaced of [project, path.join(project, 'b+results'), path.join(project, 'b+results', 'tools')]) {
      fs.rmSync(project, {
        recursive: true,
        force: true,
      });
      fs.rmSync(outside, {
        recursive: true,
        force: true,
      });
      for (let card of ['a+results', 'b+results']) {
        for (let dir of [path.join(project, card), path.join(outside, card), path.join(outside)]) {
          fs.mkdirSync(path.join(dir, 'tools'), {
            recursive: true,
          });
          fs.writeFileSync(path.join(dir, 'tools', 'file.txt'), 'x');
        }
      }
      let kept = fs.readdirSync(outside, {
        recursive: true,
      });
      await pruneToolResults({
        ...folder,
        finishedAt: (name) => {
          if (name === 'b+results') {
            fs.rmSync(replaced, {
              recursive: true,
            });
            fs.symlinkSync(outside, replaced);
          }
          return Date.now() - 31 * DAY;
        },
      });
      assert.deepEqual(fs.readdirSync(outside, {
        recursive: true,
      }), kept, replaced);
    }
    let real = `${project}-real`;
    fs.unlinkSync(path.join(project, 'b+results', 'tools'));
    fs.mkdirSync(path.join(project, 'b+results', 'tools'));
    fs.renameSync(project, real);
    fs.symlinkSync(real, project);
    await pruneToolResults({
      ...folder,
      finishedAt: () => Date.now() - 31 * DAY,
    });
    assert.ok(fs.existsSync(path.join(real, 'b+results', 'tools')), 'a project folder that is a link from the start');
  });

  it('are looked through for old ones at most once a day', async (t) => {
    let asked = 0;
    let own = {
      ...folder,
      finishedAt: () => {
        asked++;
        return null;
      },
    };
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    let store = async (text) => {
      await storedToolResult(textResult(text.repeat(INLINE_TEXT)), 'logs_read', own);
      await new Promise(resolve => setTimeout(resolve, 50));
    };
    await store('one ');
    assert.equal(asked, 1);
    clock += DAY - 1;
    await store('two ');
    assert.equal(asked, 1);
    clock += 1;
    await store('three ');
    assert.equal(asked, 2);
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
          outputSchema: {
            type: 'object',
          },
        }],
      } : textResult('word '.repeat(INLINE_TEXT))),
    };
    let hasSchema = async scope => 'outputSchema' in (await _callerTools(proxy, context(scope))).find(tool => tool.name === 'notes_read');
    assert.equal(await hasSchema(own), false, 'the client would check a shortened answer against it');
    assert.equal(await hasSchema(scopeOf({ working: false, workItemId: 'card-1', folders })), true);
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

  it('is recognised without delay in an answer with a long run of one character', () => {
    let started = performance.now();
    for (let run of [' ', '\n', '\t', '1', '1 ', 'file ', 'limit ', '1,', 'maximum size ']) {
      let long = run.repeat(200_000);
      for (let message of [long, `The file${long}`, `The file exceeds${long}`, `maximum${long}`, `The file size exceeds the limit${long}of 5`]) sizeRefusal(message);
    }
    assert.ok(performance.now() - started < 5000);
    assert.match(sizeRefusal(`The  file\t is 25 MB,\r\n which   exceeds the maximum  size of   10 MB.${' '.repeat(200_000)}`), /Limit: 10 MB/);
  });

  it('states a limit only when the answer names it as one', () => {
    for (let [message, limit] of [
      ['The file is 25 MB, which exceeds the maximum size of 10 MB', '10 MB'],
      ['Request payload size exceeds the limit: 10485760 bytes.', '10485760 bytes'],
      ['The file (25 MB) exceeds the 10 MB limit.', '10 MB'],
      ['The file size exceeded 25 MB', 'not stated in its answer'],
      ['File size exceeds the limit of 1,048,576 bytes', 'not stated in its answer'],
      ['File size exceeds the 25 MB limit; the maximum size is 10 MB', 'not stated in its answer'],
      ['File size 30 MB exceeds the limit of 20 MB', '20 MB'],
      ['Content length exceeds 10MB', 'not stated in its answer'],
      ['The file exceeds the maximum allowed size', 'not stated in its answer'],
      ['The file size (30 MB) exceeds what is allowed', 'not stated in its answer'],
      ['Response too large.', 'not stated in its answer'],
    ]) assert.ok(sizeRefusal(message)?.includes(`Limit: ${limit}.`), message);
  });

  it('leaves every other refusal as it is', async () => {
    for (let text of [
      'File not found.',
      'The value exceeds the maximum page size of 1000',
      'The response exceeds the maximum page size of 1000',
      'maximum page size is 100',
      'fontSize exceeds maximum size 400',
      'The document fontSize exceeds maximum size 400',
      'The file name exceeds 255 bytes',
      'File name length exceeds 255 bytes',
      'Content length exceeds 255 characters',
      'The content exceeds the maximum allowed size of 400',
      'The document exceeds the maximum page size',
      'The file size 30 MB exceeds your storage quota',
      'The file exceeds your storage quota of 15 GB',
    ]) {
      answer = {
        result: {
          ...textResult(text),
          isError: true,
        },
      };
      assert.deepEqual(await download(), answer.result, text);
    }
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
