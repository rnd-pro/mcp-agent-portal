import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node, Element, DocumentFragment, CustomEvent } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  Element,
  DocumentFragment,
  CustomEvent,
  location: new URL('http://127.0.0.1/#tools'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  // Itemize checks a removed item for an exit transition.
  getComputedStyle: () => ({
    transitionDuration: '0s',
    animationName: 'none',
    getPropertyValue: () => '',
  }),
});
// The task panel builds its project filter with new Option(label, value).
globalThis.Option ??= function Option(label, value) {
  let option = document.createElement('option');
  option.textContent = label;
  option.value = value;
  return option;
};
// linkedom's select.value has no setter; the filter only needs to keep the chosen value.
let selectValue = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value');
Object.defineProperty(window.HTMLSelectElement.prototype, 'value', {
  configurable: true,
  get() {
    return this.dataset.testValue ?? selectValue?.get?.call(this) ?? '';
  },
  set(value) {
    this.dataset.testValue = value;
  },
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

const RealFetch = globalThis.fetch;
const RealAlert = globalThis.alert;

/** Answers each request with the handler's result; a handler may return a promise the test resolves later. */
function stubFetch(handler) {
  let calls = [];
  globalThis.fetch = async (url, init = {}) => {
    let body = init.body ? JSON.parse(init.body) : null;
    calls.push({
      url: String(url),
      body,
    });
    let answer = await handler(String(url), body);
    return new Response(JSON.stringify(answer.body ?? {}), {
      status: answer.status ?? 200,
      headers: {
        'Content-Type': 'application/json',
      },
    });
  };
  return calls;
}

function deferred() {
  let resolve;
  let promise = new Promise((res) => {
    resolve = res;
  });
  return {
    promise,
    resolve,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const toolText = (value) => ({
  body: {
    result: {
      content: [
        {
          text: JSON.stringify(value),
        },
      ],
    },
  },
});

afterEach(() => {
  globalThis.fetch = RealFetch;
  globalThis.alert = RealAlert;
  document.body.replaceChildren();
});

describe('task and tool actions', () => {
  // Stage 1 K10: a double click on Run started two pipeline runs.
  it('sends one run_pipeline for two quick presses and keeps the button busy until the answer', async () => {
    let run = deferred();
    let alerts = [];
    globalThis.alert = (message) => alerts.push(message);
    let calls = stubFetch((url, body) => {
      if (body?.params?.name === 'run_pipeline') return run.promise;
      return toolText([]);
    });
    await import('../../web/panels/PipelineManager/PipelineManager.js');
    let manager = document.createElement('pg-pipeline-mgr');
    document.body.append(manager);
    await settle();
    manager.$.selectedPipelineId = 'nightly';

    manager.runSelectedPipeline();
    manager.runSelectedPipeline();
    await settle();
    assert.equal(calls.filter((call) => call.body?.params?.name === 'run_pipeline').length, 1);
    assert.equal(manager.$.runningPipeline, true);

    run.resolve(toolText({ ok: true }));
    await settle();
    await settle();
    assert.equal(manager.$.runningPipeline, false);
    assert.equal(alerts.length, 1);
  });

  // Stage 1 K8: the tools of a server selected before could fill the list of the server selected after it.
  it('shows only the last selected server tools when an earlier answer comes late', async () => {
    let answers = {
      alpha: deferred(),
      beta: deferred(),
    };
    stubFetch((url, body) => {
      if (url.includes('/api/instances')) return { body: [] };
      return answers[body.serverName].promise;
    });
    await import('../../web/panels/ToolExplorer/ToolExplorer.js');
    let explorer = document.createElement('pg-tool-explorer');
    document.body.append(explorer);
    await settle();

    explorer.selectServer('alpha');
    explorer.selectServer('beta');
    answers.beta.resolve({
      body: {
        tools: [
          {
            name: 'beta_tool',
          },
        ],
      },
    });
    await settle();
    answers.alpha.resolve({
      body: {
        tools: [
          {
            name: 'alpha_tool',
          },
        ],
      },
    });
    await settle();
    await settle();
    assert.deepEqual(explorer.$.tools.map((tool) => tool.name), ['beta_tool']);
    assert.equal(explorer.$.selectedServerName, 'beta');
  });

  // Stage 1 G3: a failed cancel (HTTP 500 or a tool error) looked like a success.
  it('shows a failed cancel and keeps the task buttons busy only while the call runs', async () => {
    let cancel = deferred();
    let alerts = [];
    globalThis.alert = (message) => alerts.push(message);
    let calls = stubFetch((url, body) => {
      if (body?.params?.name === 'cancel_task') return cancel.promise;
      return toolText([]);
    });
    await import('../../web/panels/ActiveTasks/ActiveTasks.js');
    let tasks = /** @type {import('../../web/panels/ActiveTasks/ActiveTasks.js').ActiveTasks} */ (document.createElement('pg-active-tasks'));
    document.body.append(tasks);
    await settle();
    tasks._tasksById = {
      'task-1': {
        status: 'running',
        prompt: 'work',
      },
    };

    let first = tasks._runTaskAction('task-1', 'cancel_task', 'text.cancelTaskFailed');
    tasks._runTaskAction('task-1', 'cancel_task', 'text.cancelTaskFailed');
    await settle();
    assert.equal(calls.filter((call) => call.body?.params?.name === 'cancel_task').length, 1);
    assert.equal(tasks.$.tasks[0].busy, true);

    cancel.resolve({
      status: 500,
      body: {
        error: 'pool unavailable',
      },
    });
    await first;
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /pool unavailable/);
    assert.equal(tasks.$.tasks[0].busy, false);
    assert.equal(tasks.$.tasks[0].status, 'running');
  });
});
