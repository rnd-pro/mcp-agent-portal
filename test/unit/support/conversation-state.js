import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OLD_MS = 48 * 3_600_000;

/**
 * Saves small conversations that were last written two days ago, in a folder that is removed after the test.
 *
 * @param {import('node:test').TestContext} t
 * @param {number} count
 */
export function saveConversations(t, count) {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-state-'));
  t.after(() => fs.rmSync(root, {
    recursive: true,
    force: true,
  }));
  let folders = {
    projects: path.join(root, 'projects'),
    archive: path.join(root, 'archive'),
  };
  let project = path.join(folders.projects, '-tmp-shop');
  fs.mkdirSync(project, { recursive: true });
  let old = new Date(Date.now() - OLD_MS);
  let sessions = Array.from({ length: count }, (_, index) => `4e5f6071-0000-4000-8000-${String(index).padStart(12, '0')}`);
  for (let sessionId of sessions) {
    let file = path.join(project, `${sessionId}.jsonl`);
    fs.writeFileSync(file, '{"turn":1}\n');
    fs.utimesSync(file, old, old);
  }
  return {
    folders,
    sessions,
  };
}

/**
 * A state of finished cards with three runs each, in which every session belongs to MAIN.
 *
 * @param {{cards: number, openCards: number, sessions: string[]}} options
 */
export function bigBoardState({ cards, openCards, sessions }) {
  let state = {
    workflowBoards: {
      board: {
        columns: [{
          id: 'ready',
        }, {
          id: 'done',
          automation: {
            action: 'close',
          },
        }],
      },
    },
    workflowCards: {},
    workflowRuns: {},
  };
  for (let index = 0; index < cards; index++) {
    let cardId = `card-${index}`;
    state.workflowCards[cardId] = {
      id: cardId,
      boardId: 'board',
      projectId: 'shop',
      columnId: index >= cards - openCards ? 'ready' : 'done',
      parentCardId: index ? 'card-0' : null,
      dependsOn: index ? [`card-${index - 1}`] : [],
      body: 'What there is to do. '.repeat(50),
      metadata: {
        enteredColumnAt: Date.now() - OLD_MS,
      },
    };
    for (let number = 0; number < 3; number++) {
      let sessionId = number ? null : sessions[index];
      state.workflowRuns[`${cardId}-${number}`] = {
        id: `${cardId}-${number}`,
        cardId,
        status: 'completed',
        taskIds: sessionId ? [sessionId] : [],
        projectOrchestrator: sessionId ? 'main' : null,
      };
    }
  }
  return Object.assign(new EventEmitter(), {
    get: key => (key ? key.split('/').reduce((node, part) => node?.[part], state) : state),
  });
}
