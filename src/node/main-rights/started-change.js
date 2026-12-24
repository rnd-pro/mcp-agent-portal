import { runtimeResultOf } from '../orchestration/runtime-signals.js';
import { MAIN_RIGHTS_STATE_PATH } from './right-record.js';
import { MAIN_RIGHT } from './rights.js';

const ENDS_THE_BACKEND = new Set([MAIN_RIGHT.RESTART, MAIN_RIGHT.UPDATE]);

/**
 * The restarts and updates a card's turns started, as far as its latest turn cannot know their end. The card that waits
 * is the one of the run: the card a right names as its target can be another one, such as the release card of an update.
 * @param {any} sg state graph
 * @param {object[]} runs of the card, oldest first
 * @returns {{pending: boolean, results: object[]}} `results`: what ended after the latest turn had started
 */
export function startedChanges(sg, runs) {
  let started = runs.filter(run => run.taskIds?.length);
  let tasks = new Set(started.flatMap(run => run.taskIds));
  let own = tasks.size ? Object.values(sg.get(MAIN_RIGHTS_STATE_PATH) ?? {})
    .filter(record => record.action === 'apply' && ENDS_THE_BACKEND.has(record.right) && tasks.has(record.taskId)) : [];
  return {
    pending: own.some(record => record.pending),
    results: own.map(record => runtimeResultOf(sg, record.id))
      .filter(result => result !== null && result.at > started.at(-1).startedAt),
  };
}
