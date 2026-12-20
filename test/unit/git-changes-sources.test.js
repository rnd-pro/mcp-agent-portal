import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ChangeSources,
  GROUP_STATUS,
  changeKey,
  changeSelectionParams,
  readChangeSelection,
  summarizeGroups,
} from '../../web/panels/GitChanges/change-sources.js';
import { repositoryLabel, toGroupView } from '../../web/panels/GitChanges/change-group-view.js';

function changeList(name, files) {
  return {
    repository: true,
    repositoryName: name,
    repositoryPrefix: '',
    branch: 'main',
    staged: [],
    unstaged: files.map((path) => ({
      path,
      oldPath: null,
      status: 'modified',
      area: 'unstaged',
      additions: 1,
      deletions: 0,
      binary: false,
    })),
    totals: {
      files: files.length,
      additions: files.length,
      deletions: 0,
    },
    truncated: false,
  };
}

function deferred() {
  let resolve;
  let reject;
  let promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    promise,
    resolve,
    reject,
  };
}

// A fetchList whose answers the test releases one by one, in any order.
function controlledFetch() {
  let calls = [];
  return {
    calls,
    fetchList(projectId, signal) {
      let call = {
        projectId,
        signal,
        ...deferred(),
      };
      calls.push(call);
      return call.promise;
    },
  };
}

let settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('Changes keyed by project and repository', () => {
  it('keeps identical paths of two repositories apart in keys, selection and diff targets', () => {
    let alpha = toGroupView({
      projectId: 'alpha',
      status: GROUP_STATUS.changed,
      data: changeList('alpha-repo', ['src/shared/config.js']),
      error: '',
      busy: false,
    }, {
      showHeading: true,
      title: 'alpha',
      selectedKey: changeKey({
        projectId: 'beta',
        area: 'unstaged',
        path: 'src/shared/config.js',
      }),
    });
    let beta = toGroupView({
      projectId: 'beta',
      status: GROUP_STATUS.changed,
      data: changeList('beta-repo', ['src/shared/config.js']),
      error: '',
      busy: false,
    }, {
      showHeading: true,
      title: 'beta',
      selectedKey: changeKey({
        projectId: 'beta',
        area: 'unstaged',
        path: 'src/shared/config.js',
      }),
    });
    let [alphaKey] = alpha.files.keys();
    let [betaKey] = beta.files.keys();
    assert.notEqual(alphaKey, betaKey);
    assert.deepEqual(JSON.parse(betaKey), [
      'beta',
      'unstaged',
      'src/shared/config.js',
    ]);
    assert.equal(alpha.state.unstagedFiles[0].isActive, false);
    assert.equal(beta.state.unstagedFiles[0].isActive, true);
    assert.equal(alpha.state.repositoryLabel, 'alpha-repo');
    assert.equal(repositoryLabel({
      repositoryName: 'monorepo',
      repositoryPrefix: 'packages/web',
    }), 'monorepo/packages/web');
  });

  it('round-trips a selection through route parameters with its project', () => {
    let target = {
      projectId: 'beta',
      area: 'staged',
      path: 'docs/a b.md',
    };
    let params = changeSelectionParams(target);
    assert.deepEqual(readChangeSelection(params), target);
    assert.equal(readChangeSelection({
      area: 'staged',
      file: 'docs/a b.md',
    }), null);
    assert.deepEqual(changeSelectionParams(null), {
      repo: null,
      area: null,
      file: null,
    });
  });
});

describe('Changes loading per repository', () => {
  it('shows each project as it answers: a slow one holds back no other and a failure stays its own', async () => {
    let fetch = controlledFetch();
    let updates = [];
    let sources = new ChangeSources({
      fetchList: fetch.fetchList,
      onUpdate: (projectId) => updates.push(projectId),
    });
    sources.setProjects([
      'slow',
      'fast',
      'broken',
    ]);
    await settle();
    assert.deepEqual(fetch.calls.map((call) => call.projectId), [
      'slow',
      'fast',
      'broken',
    ]);
    fetch.calls[1].resolve(changeList('fast-repo', ['a.js']));
    fetch.calls[2].reject(new Error('index file corrupt'));
    await settle();
    let byId = Object.fromEntries(sources.groups.map((group) => [
      group.projectId,
      group,
    ]));
    assert.equal(byId.fast.status, GROUP_STATUS.changed);
    assert.equal(byId.broken.status, GROUP_STATUS.failed);
    assert.equal(byId.broken.error, 'index file corrupt');
    assert.equal(byId.broken.busy, false);
    assert.equal(byId.slow.status, GROUP_STATUS.loading);
    assert.equal(byId.slow.busy, true);
    assert.deepEqual(summarizeGroups(sources.groups), {
      total: 3,
      loading: 1,
      settled: 2,
      failed: 1,
      changed: 1,
      files: 1,
    });
    fetch.calls[0].resolve(changeList('slow-repo', []));
    await settle();
    assert.equal(byId.slow.status, GROUP_STATUS.empty);
    assert.ok(updates.includes('slow'));
  });

  it('drops a late answer that a refresh replaced and keeps the shown list while refreshing', async () => {
    let fetch = controlledFetch();
    let sources = new ChangeSources({
      fetchList: fetch.fetchList,
      onUpdate: () => {},
    });
    sources.setProjects(['alpha']);
    await settle();
    fetch.calls[0].resolve(changeList('alpha-repo', ['first.js']));
    await settle();
    sources.refresh();
    await settle();
    let group = sources.group('alpha');
    assert.equal(group.busy, true);
    assert.equal(group.data.unstaged[0].path, 'first.js');
    sources.refresh();
    await settle();
    assert.equal(fetch.calls[1].signal.aborted, true);
    fetch.calls[2].resolve(changeList('alpha-repo', ['third.js']));
    fetch.calls[1].resolve(changeList('alpha-repo', ['second.js']));
    await settle();
    assert.equal(group.data.unstaged[0].path, 'third.js');
    assert.equal(group.busy, false);
  });

  it('keeps the last list after a failed refresh and reports the failure', async () => {
    let fetch = controlledFetch();
    let sources = new ChangeSources({
      fetchList: fetch.fetchList,
      onUpdate: () => {},
    });
    sources.setProjects(['alpha']);
    await settle();
    fetch.calls[0].resolve(changeList('alpha-repo', ['kept.js']));
    await settle();
    sources.refresh();
    await settle();
    fetch.calls[1].reject(new Error('HTTP 500'));
    await settle();
    let group = sources.group('alpha');
    assert.equal(group.status, GROUP_STATUS.changed);
    assert.equal(group.data.unstaged[0].path, 'kept.js');
    assert.equal(group.error, 'HTTP 500');
    assert.equal(group.busy, false);
  });

  it('never applies an answer for a project the view no longer shows or after it was disposed', async () => {
    let fetch = controlledFetch();
    let updates = [];
    let sources = new ChangeSources({
      fetchList: fetch.fetchList,
      onUpdate: (projectId) => updates.push(projectId),
    });
    sources.setProjects([
      'alpha',
      'beta',
    ]);
    await settle();
    sources.setProjects(['beta']);
    assert.equal(fetch.calls[0].signal.aborted, true);
    fetch.calls[0].resolve(changeList('alpha-repo', ['a.js']));
    await settle();
    assert.equal(sources.group('alpha'), null);
    sources.dispose();
    updates.length = 0;
    fetch.calls[1].resolve(changeList('beta-repo', ['b.js']));
    await settle();
    assert.deepEqual(updates, []);
    assert.equal(sources.group('beta').busy, false);
  });

  it('runs at most the configured number of requests at once', async () => {
    let fetch = controlledFetch();
    let sources = new ChangeSources({
      fetchList: fetch.fetchList,
      onUpdate: () => {},
      concurrency: 2,
    });
    sources.setProjects([
      'a',
      'b',
      'c',
    ]);
    await settle();
    assert.equal(fetch.calls.length, 2);
    fetch.calls[0].resolve(changeList('a', []));
    await settle();
    assert.equal(fetch.calls.length, 3);
    assert.equal(fetch.calls[2].projectId, 'c');
  });

  // Stage 1 S10/S11: the first load showed only text, and a failed refresh offered no Retry.
  it('gives each group its own load region: placeholder, refresh progress, failed or kept list with Retry', async () => {
    let fetch = controlledFetch();
    let sources = new ChangeSources({
      fetchList: fetch.fetchList,
      onUpdate: () => {},
    });
    sources.setProjects([
      'alpha',
      'beta',
    ]);
    await settle();
    let view = (projectId) => toGroupView(sources.group(projectId), {
      showHeading: true,
      title: projectId,
      selectedKey: '',
    }).state;
    assert.equal(view('alpha').regionState, 'loading');
    assert.equal(view('alpha').statusText, '');

    fetch.calls[0].resolve(changeList('alpha-repo', ['kept.js']));
    fetch.calls[1].reject(new Error('index file corrupt'));
    await settle();
    assert.equal(view('alpha').regionState, 'ready');
    assert.equal(view('beta').regionState, 'failed');
    assert.equal(view('beta').errorText, 'index file corrupt');
    assert.equal(view('beta').regionStatusText, view('beta').failedText);

    sources.refresh();
    await settle();
    assert.equal(view('alpha').regionState, 'refreshing');
    assert.equal(view('alpha').stagedFiles.length + view('alpha').unstagedFiles.length, 1);
    fetch.calls[2].reject(new Error('HTTP 500'));
    await settle();
    let alpha = view('alpha');
    assert.equal(alpha.regionState, 'ready');
    assert.equal(alpha.errorText, 'HTTP 500');
    assert.notEqual(alpha.failedText, view('beta').failedText);
    assert.equal(alpha.unstagedFiles[0].name, 'kept.js');
  });

  it('reloads only the project whose Retry was pressed', async () => {
    let fetch = controlledFetch();
    let sources = new ChangeSources({
      fetchList: fetch.fetchList,
      onUpdate: () => {},
    });
    sources.setProjects([
      'alpha',
      'beta',
    ]);
    await settle();
    fetch.calls[0].resolve(changeList('alpha-repo', ['a.js']));
    fetch.calls[1].reject(new Error('HTTP 500'));
    await settle();
    sources.reload('beta');
    sources.reload('gone');
    await settle();
    assert.deepEqual(fetch.calls.slice(2).map((call) => call.projectId), ['beta']);
    fetch.calls[2].resolve(changeList('beta-repo', ['b.js']));
    await settle();
    assert.equal(sources.group('beta').status, GROUP_STATUS.changed);
    assert.equal(sources.group('beta').error, '');
  });
});
