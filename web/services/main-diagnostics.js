function metric(value, unit) {
  return Number.isFinite(value) ? `${value} ${unit}` : '—';
}

function describe(context, reflectionLabel) {
  let lines = [`${context.mode} · ${context.sessionId}`];
  for (let item of context.signals.slice(-10)) {
    lines.push(`${item.signal} · ${item.projectId} · ${item.taskId ?? '—'} · `
      + `${item.runId ?? '—'} · r${item.revision ?? '—'}`);
  }
  for (let item of context.observations) {
    let evidence = item.evidence.map(entry => `${entry.source} ${entry.id ?? '—'}`).join(', ');
    lines.push(`${item.projectId} · ${item.taskId} · ${item.runId} · r${item.revision}`);
    lines.push(`${item.classification} · ${item.confidence} · ${evidence}`);
    if (item.reflection) lines.push(`${reflectionLabel} · ${item.reflection.revision ?? '—'}`);
  }
  for (let item of context.outcomes) {
    let { baseline, outcome } = item.comparison;
    lines.push(`${item.cardId} · ${baseline.review ?? '—'} → ${outcome.review ?? '—'}`);
    lines.push(`${metric(baseline.costUsd, 'USD')} → ${metric(outcome.costUsd, 'USD')} · `
      + `${metric(baseline.durationMs, 'ms')} → ${metric(outcome.durationMs, 'ms')}`);
  }
  return lines.join('\n');
}

/**
 * Create a read-only attachment to MAIN's local diagnostic view.
 * @param {(text: string) => void} render
 * @returns {{
 *   open: (chatId: string, unavailable: string, reflectionLabel: string) => Promise<void>,
 *   close: () => void
 * }}
 */
export function createMainDiagnostics(render) {
  let stream = null;
  let timer = null;
  let refreshTimer = null;
  let generation = 0;
  let request = 0;

  function close() {
    generation++;
    stream?.close();
    stream = null;
    clearTimeout(timer);
    clearTimeout(refreshTimer);
    timer = null;
    refreshTimer = null;
    render('');
  }

  async function open(chatId, unavailable, reflectionLabel) {
    close();
    let current = generation;
    async function readContext() {
      let response = await fetch('/api/chats/messages/page', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, selection: 'main-diagnostics' }),
      });
      let data = await response.json();
      return response.ok ? data.diagnostics : null;
    }

    async function refresh() {
      let latest = ++request;
      try {
        let context = await readContext();
        if (generation !== current || request !== latest) return;
        if (!context?.active || context.sessionId !== sessionId) return close();
        render(describe(context, reflectionLabel));
      } catch {
        if (generation === current && request === latest) close();
      }
    }

    let sessionId;
    try {
      let context = await readContext();
      if (generation !== current) return;
      if (!context?.active || context.expiresAt <= Date.now()) return render(unavailable);
      sessionId = context.sessionId;
      stream = new EventSource('/api/observe/events?sessionId=' + encodeURIComponent(context.sessionId));
      stream.onmessage = event => {
        if (generation !== current) return;
        try {
          if (JSON.parse(event.data).signal === 'stopped') return close();
          clearTimeout(refreshTimer);
          refreshTimer = setTimeout(refresh, 200);
        } catch {
          close();
        }
      };
      stream.onerror = () => { if (generation === current) close(); };
      timer = setTimeout(close, Math.max(0, context.expiresAt - Date.now()));
      render(describe(context, reflectionLabel));
    } catch {
      if (generation === current) {
        close();
        render(unavailable);
      }
    }
  }

  return { open, close };
}
