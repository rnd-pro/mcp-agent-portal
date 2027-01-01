import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMainResults } from '../../src/node/orchestration/main-results.js';
import { createStopVerdicts } from '../../src/node/orchestration/stop-verdicts.js';

const KINDS = ['waits', 'waits', 'waits', 'waits', 'works', 'person', 'blocked', 'rejected'];

// A graph is a list of cards with the indexes they depend on. Reads of one card are counted.
function graphOf(cards) {
  let byId = new Map(cards.map(card => [card.id, card]));
  let reads = new Map();
  let closedAs = card => (card.kind === 'rejected' ? 'rejected' : null);
  let upstreamOf = card => card.dependsOn.map(id => byId.get(id) ?? {
    cardId: id,
    proof: null,
    title: id,
    reason: 'The card no longer exists.',
  });
  let progressOf = card => {
    reads.set(card.id, (reads.get(card.id) ?? 0) + 1);
    if (['works', 'person'].includes(card.kind)) return { proof: card.kind };
    let stopped = card.kind === 'blocked';
    return {
      proof: null,
      stopped,
      upstream: stopped ? [] : upstreamOf(card),
      anyUpstream: Boolean(card.metadata.joinPolicy),
      reason: `${card.id} rests.`,
    };
  };
  let restsForPerson = card => card.resting;
  let results = createMainResults(/** @type {any} */ ({
    childrenOf: () => [],
    closedAs,
    progressOf,
  }));
  return {
    byId,
    reads,
    closedAs,
    upstreamOf,
    progressOf,
    restsForPerson,
    results,
    verdicts: () => createStopVerdicts({
      progressOf,
      progressWith: results.progress,
      upstreamOf,
      closedAs,
      closedReason: () => 'It was rejected.',
      restsForPerson,
    }),
  };
}

// The definition: follow each path, and a card met again on its own path proves nothing.
function naiveStopOf({ closedAs, upstreamOf, progressOf, restsForPerson, results }, card, path = new Set([card.id])) {
  let open = upstreamOf(card);
  let stopped = open.filter(item => {
    if (!item.id || closedAs(item) || path.has(item.id)) return true;
    if (results.progress(item).proof) return false;
    if (progressOf(item).stopped) return true;
    return upstreamOf(item).length
      ? Boolean(naiveStopOf({ closedAs, upstreamOf, progressOf, restsForPerson, results }, item, new Set(path).add(item.id)))
      : !restsForPerson(item);
  });
  return card.metadata.joinPolicy && stopped.length < open.length ? null : stopped[0] ?? null;
}

// Mulberry32, so each run judges the same graphs.
function randomFrom(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe('the stops of one audit', () => {
  it('equal the verdicts of a walk along each path, in any order of the cards', () => {
    let random = randomFrom(20);
    let pick = count => Math.floor(random() * count);
    let seen = { stopped: 0, open: 0 };
    for (let round = 0; round < 1500; round += 1) {
      let size = 2 + pick(5);
      let cards = Array.from({ length: size }, (_, index) => ({
        id: `c${index}`,
        title: `Card ${index}`,
        kind: KINDS[pick(KINDS.length)],
        resting: random() < 0.6,
        dependsOn: [...new Set(Array.from({ length: pick(4) }, () => pick(size + (random() < 0.1 ? 1 : 0))))]
          .filter(target => target !== index).map(target => `c${target}`),
        metadata: random() < 0.3 ? { joinPolicy: 'any' } : {},
      }));
      let graph = graphOf(cards);
      let verdicts = graph.verdicts();
      let asked = cards.filter(card => !graph.results.progress(card).proof);
      for (let card of asked.sort(() => random() - 0.5)) {
        let expected = naiveStopOf(graph, card);
        assert.equal(Boolean(verdicts.stoppedUpstream(card)), Boolean(expected), `round ${round}: ${card.id} in ${JSON.stringify(cards)}`);
        seen[expected ? 'stopped' : 'open'] += 1;
      }
    }
    assert.ok(seen.stopped > 500 && seen.open > 500, JSON.stringify(seen));
  });

  for (let [name, first] of Object.entries({
    stopped: {
      kind: 'blocked',
      resting: false,
    },
    'left to a person': {
      kind: 'waits',
      resting: true,
    },
  })) {
    it(`read each card of a dense plan once when its first card is ${name}`, () => {
      let cards = Array.from({ length: 20 }, (_, index) => ({
        id: `c${index}`,
        title: `Card ${index}`,
        kind: 'waits',
        resting: false,
        dependsOn: [1, 2, 3].filter(back => back <= index).map(back => `c${index - back}`),
        metadata: {},
        ...(index ? {} : first),
      }));
      let graph = graphOf(cards);
      let verdicts = graph.verdicts();
      let stops = cards.slice(1).map(card => verdicts.stoppedUpstream(card));
      assert.equal(stops.every(stop => stop?.id === 'c0'), first.kind === 'blocked');
      assert.equal(stops.some(Boolean), first.kind === 'blocked');
      assert.ok(Math.max(...graph.reads.values()) === 1, JSON.stringify([...graph.reads]));
    });
  }
});
