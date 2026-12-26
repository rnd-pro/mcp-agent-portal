// A temporary repository with a shared copy, for the tests of src/node/shared-copy.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSharedCopies } from '../../src/node/shared-copy/shared-copies.js';
import { StateGraph } from '../../src/node/state-graph.js';

/**
 * @param {string[]} args
 * @param {string} cwd
 * @returns {string}
 */
export function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * @param {string} dir
 * @param {Record<string, string>} files
 */
export function writeFiles(dir, files) {
  for (let [file, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), contents);
  }
}

/**
 * @param {string} dir
 * @param {string} file
 * @returns {string}
 */
export function read(dir, file) {
  return fs.readFileSync(path.join(dir, file), 'utf8');
}

/**
 * @param {Record<string, string>} [files]
 * @returns {{ root: string, repo: string }}
 */
export function temporaryRepo(files = {}) {
  let root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shared-copy-')));
  let repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.name', 'Repo Owner'], repo);
  git(['config', 'user.email', 'owner@example.com'], repo);
  writeFiles(repo, { '.gitignore': 'dist/\n', 'src/a.js': 'a1\n', 'src/b.js': 'b1\n', 'src/c.js': 'c1\n', ...files });
  git(['add', '-A'], repo);
  git(['commit', '-qm', 'base'], repo);
  return { root, repo };
}

/**
 * Git settings of the user instead of those of the person who runs the tests.
 * @param {string} root a temporary folder
 * @param {string[][]} settings names and values
 * @returns {() => void} ends their use
 */
export function userGitConfig(root, settings) {
  let before = process.env.GIT_CONFIG_GLOBAL;
  let file = path.join(root, 'user.gitconfig');
  for (let [name, value] of settings) git(['config', '--file', file, '--add', name, value], root);
  process.env.GIT_CONFIG_GLOBAL = file;
  return () => {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  };
}

/**
 * The shared copy of a temporary repository with cards that the test controls.
 * @param {{ root: string, repo: string }} place
 */
export function sharedFixture({ root, repo }) {
  let stateGraph = new StateGraph({
    snapshotPath: path.join(root, 'state.json'), walPath: path.join(root, 'state.wal'), chatsDir: path.join(root, 'chats'),
  });
  stateGraph.commit([{ op: 'set', path: 'projects/demo', value: { id: 'demo', path: repo, workingCopy: 'shared' } }], 'test');
  let cards = new Map();
  let running = new Set();
  let finished = new Set();
  let paused = new Set();
  let notes = [];
  let clock = 1000;
  let copies = createSharedCopies({
    stateGraph,
    now: () => clock++,
    source: 'test',
    owner: 'owner-1',
    worktreeRootFor: () => path.join(root, 'copies'),
    projectsRootFor: () => null,
    cardOf: id => cards.get(id) ?? null,
    isRunning: id => running.has(id),
    isFinished: card => finished.has(card.id),
    pauseOver: card => (paused.has(card.id) ? { cardId: card.id } : null),
    notify: (cardId, kind, detail, eventId) => notes.push({ cardId, kind, detail, eventId }),
    forgetFiles: () => {},
  });
  return {
    stateGraph,
    copies,
    cards,
    running,
    finished,
    paused,
    notes,
    advance(ms) {
      clock += ms;
    },
    /** A card that works in the shared copy. */
    async card(id, metadata = {}) {
      let card = { id, title: `Change ${id}`, projectId: 'demo', metadata };
      cards.set(id, card);
      let made = await copies.ensure(card, repo);
      if (!made || 'error' in made) throw new Error(made?.error ?? 'the card got no shared copy');
      card.metadata = { ...metadata, worktree: made.record };
      return card;
    },
    async close() {
      await stateGraph.flushChatWrites();
      stateGraph.flush();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
