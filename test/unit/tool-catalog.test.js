import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { toolCatalogOf } from '../../src/node/proxy/tool-catalog.js';

const LIST_CHANGED = {
  method: 'notifications/tools/list_changed',
};

describe('the catalog a start reads', () => {
  let hub;
  let asked;
  let answers;

  function connect(name) {
    hub.servers.set(name, {
      process: {},
    });
  }

  function lists(name, tools) {
    answers.set(name, async () => ({
      tools: tools.map(tool => ({
        name: tool,
      })),
    }));
  }

  let settled = () => new Promise(resolve => setImmediate(resolve));

  async function snapshot() {
    let started = performance.now();
    let { tools, failed } = await toolCatalogOf(hub).snapshot();
    return {
      names: tools.map(tool => tool.name),
      failed,
      ms: performance.now() - started,
    };
  }

  beforeEach(() => {
    asked = [];
    answers = new Map();
    let callbacks = [];
    hub = {
      servers: new Map(),
      requestFromChild: (name) => {
        asked.push(name);
        return answers.get(name)();
      },
      addMultiplexerCallback: callback => callbacks.push(callback),
      tell: (name, msg) => callbacks.forEach(callback => callback(name, msg)),
    };
    for (let name of ['notes', 'agent-pool']) connect(name);
    lists('notes', ['read_note']);
  });

  it('is kept: the next start sends no request, and the internal server is never asked', async () => {
    assert.deepEqual((await snapshot()).names, ['read_note']);
    let { names, failed } = await snapshot();
    assert.deepEqual([names, failed, asked], [['read_note'], [], ['notes']]);
  });

  it('marks a server that is not connected at once, without asking it, and keeps what it listed', async () => {
    hub.servers.set('down', {
      process: null,
    });
    assert.deepEqual((await snapshot()).failed, ['down']);
    assert.deepEqual(asked, ['notes']);
    hub.servers.get('notes').process = null;
    let { names, failed } = await snapshot();
    assert.deepEqual([names, failed, asked], [['read_note'], ['notes', 'down'], ['notes']]);
  });

  it('waits a moment, and only once, for a server that never answers', async () => {
    connect('silent');
    answers.set('silent', () => new Promise(() => {}));
    let first = await snapshot();
    assert.deepEqual([first.names, first.failed], [['read_note'], ['silent']]);
    assert.ok(first.ms < 450, `${first.ms} ms`);
    let next = await snapshot();
    assert.deepEqual(next.failed, ['silent']);
    assert.ok(next.ms < 100, `${next.ms} ms`);
    assert.deepEqual(asked, ['notes', 'silent'], 'one open request');
  });

  it('includes a server whose first listing takes a moment', async () => {
    connect('slow');
    answers.set('slow', async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      return {
        tools: [{
          name: 'slow_tool',
        }],
      };
    });
    let { names, failed } = await snapshot();
    assert.deepEqual([names, failed], [['read_note', 'slow_tool'], []]);
  });

  it('asks a server when it connects and when it reports a change, also while an answer is on its way', async () => {
    toolCatalogOf(hub).watch();
    hub.onServerConnected('notes');
    hub.onServerConnected('agent-pool');
    await settled();
    assert.deepEqual(asked, ['notes']);
    let answer;
    answers.set('notes', () => new Promise((resolve) => {
      answer = resolve;
    }));
    hub.tell('notes', LIST_CHANGED);
    await settled();
    lists('notes', ['read_note', 'new_note']);
    hub.tell('notes', LIST_CHANGED);
    answer({
      tools: [{
        name: 'read_note',
      }],
    });
    await settled();
    assert.deepEqual((await snapshot()).names, ['read_note', 'new_note']);
    assert.deepEqual(asked, ['notes', 'notes', 'notes']);
  });

  it('marks a server that came back until it listed its tools again', async () => {
    await snapshot();
    let answer;
    answers.set('notes', () => new Promise((resolve) => {
      answer = resolve;
    }));
    connect('notes');
    let back = await snapshot();
    assert.deepEqual([back.names, back.failed], [['read_note'], ['notes']]);
    answer({
      tools: [],
    });
    await settled();
    let listed = await snapshot();
    assert.deepEqual([listed.names, listed.failed], [[], []]);
  });

  it('renews an old listing without waiting for it, and marks the server when it fails', async (t) => {
    await snapshot();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now + 60_000);
    answers.set('notes', async () => {
      throw new Error('Timeout');
    });
    let renewed = await snapshot();
    assert.deepEqual([renewed.names, renewed.failed, asked.length], [['read_note'], [], 2]);
    await settled();
    let failed = await snapshot();
    assert.deepEqual([failed.names, failed.failed, asked.length], [['read_note'], ['notes'], 2]);
  });
});
