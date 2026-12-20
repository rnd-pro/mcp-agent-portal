// The review view (pg-review-set) mounted under linkedom with the Portal routes stubbed and the library's source
// engine test double in place of CodeMirror: files, hidden group, a keyboard comment request from the engine, the
// composer, Viewed and round submit all go through the engine contract only.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, Element, customElements, Node, CustomEvent, Event } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  Element,
  customElements,
  Node,
  CustomEvent,
  Event,
  MutationObserver: window.MutationObserver,
  location: new URL('http://127.0.0.1/#changes?project=p1&review=review-1'),
  history: {
    replaceState: (_state, _title, url) => {
      globalThis.location.hash = url;
    },
  },
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: (handle) => clearTimeout(handle),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

const { configurePortalLocalization } = await import('../../web/common/localization.js');
configurePortalLocalization({
  settings: {
    localization: {
      mode: 'en',
    },
  },
  storage: {
    getItem: () => null,
  },
  document,
});
const { createSourceEngineLoader } = await import('symbiote-ui/display/source-engine');
const { createTestSourceEngine } = await import('symbiote-ui/display/source-engine/test-double');
const {
  commentRows,
  latestPublication,
  navigationKeys,
  reviewFileKey,
  stepKey,
} = await import('../../web/panels/GitChanges/review-view-model.js');
const { tPortal } = await import('../../web/common/localization.js');
const { REVIEW_LOCALE_MESSAGES } = await import('../../web/common/review-locales.js');
await import('../../web/panels/GitChanges/ReviewSet.js');

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

function file(path, extra = {}) {
  return {
    path,
    oldPath: null,
    status: 'modified',
    oldBlob: '1'.repeat(40),
    newBlob: '2'.repeat(40),
    submodule: false,
    additions: 1,
    deletions: 1,
    touchedBy: [
      {
        sha: 'c'.repeat(40),
        short: 'ccccccc',
      },
    ],
    excludedBy: [],
    hidden: null,
    viewed: false,
    viewedStale: false,
    sinceLastReview: null,
    comments: {
      open: 0,
      total: 0,
    },
    ...extra,
  };
}

function listing(state) {
  return {
    id: 'review-1',
    cardId: 'card-1',
    title: 'Owner run controls',
    round: state.round,
    rounds: state.rounds,
    entries: [
      {
        id: 'root',
        kind: 'repository',
        label: 'portal',
        path: '',
        base: BASE,
        head: HEAD,
        commits: [
          {
            sha: 'c'.repeat(40),
            short: 'ccccccc',
            subject: 'task commit',
            included: true,
            reason: '',
          },
        ],
        files: [
          file('src/a.js', {
            viewed: state.viewed,
          }),
          file('package-lock.json', {
            hidden: 'dependency',
          }),
        ],
        hidden: {
          total: 1,
          generated: 0,
          dependency: 1,
          build: 0,
        },
      },
    ],
    comments: state.comments,
    progress: {
      viewed: state.viewed ? 1 : 0,
      total: 2,
    },
    headUpdate: null,
  };
}

const PATCH = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1,3 +1,3 @@\n line 1\n-line 2\n+changed\n line 3\n';

describe('review view against the engine test double', () => {
  let requests = [];
  let state = {
    round: 1,
    rounds: [
      {
        number: 1,
        status: 'open',
      },
    ],
    viewed: false,
    comments: [],
  };
  let panel;
  let engine = createTestSourceEngine();
  let realFetch = globalThis.fetch;

  before(async () => {
    globalThis.fetch = async (url, options = {}) => {
      let parsed = new URL(url, 'http://127.0.0.1');
      let body = options.body ? JSON.parse(options.body) : null;
      requests.push({
        route: parsed.pathname,
        method: options.method || 'GET',
        body,
      });
      let result = null;
      if (parsed.pathname === '/api/review/set') result = listing(state);
      if (parsed.pathname === '/api/review/diff') {
        result = {
          path: 'src/a.js',
          oldPath: null,
          patch: PATCH,
          binary: false,
          truncated: false,
          originalText: 'line 1\nline 2\nline 3\n',
          modifiedText: 'line 1\nchanged\nline 3\n',
          repository: 'portal',
          revision: HEAD,
          originalRevision: BASE,
        };
      }
      if (parsed.pathname === '/api/review/viewed') state.viewed = body.viewed;
      if (parsed.pathname === '/api/review/comment') {
        state.comments.push({
          id: 'comment-1',
          round: 1,
          entryId: body.entry,
          path: body.path,
          side: body.side,
          startLine: body.startLine,
          endLine: body.endLine,
          body: body.body,
          state: 'open',
        });
        result = state.comments.at(-1);
      }
      if (parsed.pathname === '/api/review/preview') {
        result = {
          round: 1,
          message: 'Review round 1: changes requested.',
          section: '[agent-portal review review-1 round 1]',
          documentId: null,
        };
      }
      if (parsed.pathname === '/api/review/submit') {
        state.round = 2;
        state.rounds = [
          {
            number: 1,
            status: 'submitted',
            decision: body.decision,
            publication: {
              status: 'not_published',
              reason: 'unreachable',
            },
          },
          {
            number: 2,
            status: 'open',
          },
        ];
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result,
        }),
      };
    };
    panel = document.createElement('pg-review-set');
    document.body.append(panel);
    await new Promise((resolve) => setTimeout(resolve, 0));
    panel.ref.diff.setSourceEngine(createSourceEngineLoader(() => engine));
    await panel.open({
      setId: 'review-1',
      cardId: '',
      projectId: 'p1',
    });
  });

  after(() => {
    globalThis.fetch = realFetch;
    panel.remove();
  });

  it('lists the files with the hidden group collapsed and the progress of the round', () => {
    let [entry] = panel.$.entries;
    assert.deepEqual(entry.files.map((row) => row.path), ['src/a.js']);
    assert.equal(entry.hiddenText, '1 hidden: 1 dependency');
    assert.equal(panel.$.progressText, '0 of 2 viewed');
    assert.equal(panel.$.roundText, 'Round 1');
  });

  it('shows a file through the engine and opens the composer on its comment request', async () => {
    await panel.selectFile(reviewFileKey('root', 'src/a.js'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(panel.$.hasDiff, true);
    assert.equal(panel.ref.diff.getSourceEngineState().engine, 'test-double');
    let mount = engine.calls.filter((call) => call.name === 'mountDiff').at(-1);
    assert.equal(mount.args[0].commentable, true);
    mount.args[0].onCommentRequest({
      side: 'modified',
      startLine: 2,
      endLine: 2,
      hunkIndex: 0,
      hunkHeader: '@@ -1,3 +1,3 @@',
    });
    assert.equal(panel.ref.comments.$.composing, true);
    assert.match(panel.ref.comments.$.composerLabel, /src\/a\.js, line 2/);
    panel.ref.comments.ref.body.value = 'Name the pause branch.';
    panel.ref.comments.ref.body.dispatchEvent(Object.assign(new Event('keydown'), {
      key: 'Enter',
      ctrlKey: true,
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    let added = requests.find((request) => request.route === '/api/review/comment');
    assert.deepEqual({
      entry: added.body.entry,
      path: added.body.path,
      side: added.body.side,
      startLine: added.body.startLine,
      hunkHeader: added.body.hunkHeader,
      body: added.body.body,
    }, {
      entry: 'root',
      path: 'src/a.js',
      side: 'modified',
      startLine: 2,
      hunkHeader: '@@ -1,3 +1,3 @@',
      body: 'Name the pause branch.',
    });
    assert.equal(panel.ref.comments.$.composing, false);
    assert.equal(panel.ref.comments.$.comments.length, 1);
  });

  it('keeps the selected file in the address and opens it again from there', async () => {
    assert.equal(location.hash, '#changes?project=p1&review=review-1&entry=root&file=src%2Fa.js');
    let reloaded = document.createElement('pg-review-set');
    document.body.append(reloaded);
    await new Promise((resolve) => setTimeout(resolve, 0));
    reloaded.ref.diff.setSourceEngine(createSourceEngineLoader(() => createTestSourceEngine()));
    await reloaded.open({
      setId: 'review-1',
      cardId: '',
      projectId: 'p1',
    });
    assert.equal(reloaded.$.detailTitle, 'src/a.js');
    assert.equal(reloaded.$.hasDiff, true);
    reloaded.remove();
    await panel.open({
      setId: 'other-set',
      cardId: '',
      projectId: 'p1',
    });
    assert.match(location.hash, /entry=root&file=src%2Fa\.js/, 'the address of another set is left as it is');
    await panel.open({
      setId: 'review-1',
      cardId: '',
      projectId: 'p1',
    });
    assert.equal(panel.$.detailTitle, 'src/a.js');
  });

  it('walks changes through the diff contract and files in list order', async () => {
    let revealed = [];
    let reveal = panel.ref.diff.revealChunk.bind(panel.ref.diff);
    panel.ref.diff.revealChunk = (index) => {
      revealed.push(index);
      return reveal(index);
    };
    panel.$.onNextChange();
    panel.$.onNextChange();
    assert.deepEqual(revealed, [0], 'one change: the second step stays on it');
    panel.$.onNextFile();
    assert.equal(panel.$.detailTitle, 'src/a.js', 'the hidden file is skipped while its group is closed');
  });

  it('submits one round and shows that it is not published with Retry', async () => {
    let submitted = panel.ref.submit;
    panel.$.onSubmit();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(submitted.$.message, 'Review round 1: changes requested.');
    assert.equal(submitted.$.noRecord, true);
    await submitted.$.onSend();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(requests.filter((request) => request.route === '/api/review/submit').length, 1);
    assert.equal(panel.$.publicationText, 'Round 1 not published: Google Docs could not be reached');
    assert.equal(panel.$.canRetry, true);
    assert.equal(panel.$.roundText, 'Round 2');
  });
});

describe('review view model', () => {
  it('keeps the review catalogs aligned across languages', () => {
    let keys = Object.keys(REVIEW_LOCALE_MESSAGES.en).sort();
    assert.deepEqual(Object.keys(REVIEW_LOCALE_MESSAGES.ru).sort(), keys);
    assert.deepEqual(Object.keys(REVIEW_LOCALE_MESSAGES.es).sort(), keys);
  });

  it('walks visible files, and hidden ones only while their group is open, without wrapping', () => {
    let views = [
      {
        entryId: 'root',
        files: [
          {
            key: 'a',
          },
          {
            key: 'b',
          },
        ],
        hiddenFiles: [
          {
            key: 'lock',
          },
        ],
      },
    ];
    let closed = navigationKeys(views);
    assert.deepEqual(closed, [
      'a',
      'b',
    ]);
    assert.equal(stepKey(closed, 'b', 1), null);
    assert.equal(stepKey(closed, '', -1), 'b');
    assert.deepEqual(navigationKeys(views, new Set(['root'])), [
      'a',
      'b',
      'lock',
    ]);
  });

  it('reads the latest submitted round and labels outdated comments with their best match', () => {
    assert.equal(latestPublication([
      {
        number: 1,
        status: 'open',
      },
    ]), null);
    assert.deepEqual(latestPublication([
      {
        number: 1,
        status: 'submitted',
        decision: 'approved',
        publication: {
          status: 'published',
          link: 'https://docs.google.com/document/d/test-review-log/edit',
        },
      },
      {
        number: 2,
        status: 'open',
      },
    ]), {
      number: 1,
      decision: 'approved',
      state: 'published',
      reason: '',
      link: 'https://docs.google.com/document/d/test-review-log/edit',
    });
    let [row] = commentRows([
      {
        id: 'c1',
        round: 1,
        path: 'src/a.js',
        side: 'modified',
        startLine: 4,
        endLine: 5,
        body: 'Check this.',
        state: 'outdated',
        suggestedLine: 9,
        excerpt: {
          lines: [
            'old line',
          ],
        },
      },
    ], 2, tPortal);
    assert.equal(row.anchorText, 'src/a.js, lines 4-5');
    assert.match(row.note, /line 9 \(approximate\)/);
    assert.equal(row.excerpt, 'old line');
    assert.equal(row.canRemove, false);
  });
});
