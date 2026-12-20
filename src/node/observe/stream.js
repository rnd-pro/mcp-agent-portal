import { limit } from './errors.js';
import { isDiagnosticCard, observeKey, trackerTaskNumber } from './evidence.js';

function runSignal(graph, session, run) {
  if (!session.signals.includes('runs') || !observeKey(run?.cardId) || !observeKey(run.id)) return null;
  let card = graph.get('workflowCards/' + run.cardId);
  if (!card || isDiagnosticCard(card) || !session.projectIds.includes(card.projectId)) return null;
  return {
    signal: 'runs', projectId: card.projectId, cardId: card.id, runId: run.id,
    taskId: run.taskIds?.[0] ?? null, taskNumber: trackerTaskNumber(card),
    revision: card.metadata?.tracker?.workRevision ?? card.metadata?.tracker?.revision ?? card.version,
    status: run.status,
  };
}

function returnSignals(graph, session, card) {
  if (!session.signals.includes('returns') || !card || isDiagnosticCard(card)
    || !session.projectIds.includes(card.projectId)) return [];
  return (card.metadata?.returns ?? []).slice(-12).filter(item => {
    let run = observeKey(item.runId) && graph.get('workflowRuns/' + item.runId);
    return run?.cardId === card.id && (!item.taskId || run.taskIds?.includes(item.taskId));
  }).map(item => ({
    signal: 'returns', projectId: card.projectId, cardId: card.id, runId: item.runId ?? null,
    taskId: item.taskId ?? null, taskNumber: trackerTaskNumber(card),
    revision: card.metadata?.tracker?.workRevision ?? card.metadata?.tracker?.revision ?? card.version,
    eventId: item.eventId ?? item.correlationId, status: item.kind,
  }));
}

/**
 * Return a bounded set of references for an already authorized MAIN turn.
 * @param {import('../state-graph.js').StateGraph} graph
 * @param {{signals: string[], projectIds: string[]}} session
 * @returns {Array<{signal: string, projectId: string, cardId: string, runId: string,
 *   taskId: string|null, taskNumber: string|null, revision: number}>}
 */
export function recentSignals(graph, session) {
  let runs = Object.values(graph.get('workflowRuns') ?? {})
    .map(run => runSignal(graph, session, run)).filter(Boolean).slice(-10);
  let returns = session.signals.includes('returns')
    ? Object.values(graph.get('workflowCards') ?? {}).flatMap(card => returnSignals(graph, session, card))
      .slice(-10) : [];
  return [...runs, ...returns];
}

/**
 * Attach a scoped projection to the existing graph commit stream until stop or expiry.
 * @param {import('../state-graph.js').StateGraph} graph
 * @param {{current: (id: string) => {expiresAt: number, signals: string[], projectIds: string[]}}} service
 * @param {string} sessionId
 * @param {import('node:http').ServerResponse} res
 * @returns {void}
 */
export function streamObserve(graph, service, sessionId, res) {
  let session = service.current(sessionId);
  let streams = activeStreams.get(graph) ?? new Set();
  if (streams.size >= 4) throw limit('Diagnostic stream limit reached.');
  activeStreams.set(graph, streams);
  streams.add(res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive',
  });
  let timer;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    graph.off('commit', update);
    streams.delete(res);
    if (!res.writableEnded) res.end();
  }

  function publish(data) {
    if (!res.write('data: ' + JSON.stringify(data) + '\n\n')) close();
  }

  function update(change) {
    if (closed) return;
    try {
      session = service.current(sessionId);
    } catch {
      publish({ signal: 'stopped' });
      close();
      return;
    }
    let signals = [];
    if (!change) {
      signals = Object.values(graph.get('workflowRuns') ?? {})
        .map(run => runSignal(graph, session, run)).filter(Boolean).slice(-50);
      if (session.signals.includes('returns')) {
        signals.push(...Object.values(graph.get('workflowCards') ?? {})
          .flatMap(card => returnSignals(graph, session, card)).slice(-50));
      }
    } else {
      for (let op of change.ops) {
        let [collection, id] = op.path.split('/');
        if (!id) continue;
        if (collection === 'workflowRuns') {
          let signal = runSignal(graph, session, graph.get('workflowRuns/' + id));
          if (signal) signals.push(signal);
        } else if (collection === 'workflowCards') {
          let card = graph.get('workflowCards/' + id);
          signals.push(...returnSignals(graph, session, card));
          if (card && !isDiagnosticCard(card) && session.signals.includes('runs')
            && session.projectIds.includes(card.projectId)) {
            let run = Object.values(graph.get('workflowRuns') ?? {})
              .filter(item => item.cardId === id).sort((a, b) => b.startedAt - a.startedAt)[0];
            let signal = runSignal(graph, session, run);
            if (signal) signals.push(signal);
          }
        }
      }
    }
    for (let signal of signals.slice(-50)) {
      if (closed) break;
      publish(signal);
    }
  }

  graph.on('commit', update);
  res.on('close', close);
  timer = setTimeout(close, Math.max(0, session.expiresAt - Date.now()));
  timer.unref?.();
  update();
}

const activeStreams = new WeakMap();
