import { tPortal } from '../../common/localization.js';

function clock(ts) {
  return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatUsage(usage) {
  if (!usage) return '';
  let counts = [['in', usage.input], ['out', usage.output], ['cached', usage.cacheRead]]
    .filter(([, value]) => Number.isFinite(value))
    .map(([name, value]) => name + ' ' + value.toLocaleString());
  return counts.join(' · ');
}

function buildStep(id, title, status, events, description, usage, openIds) {
  let sorted = [...events].sort((a, b) => a.ts - b.ts);
  return {
    id,
    title,
    status,
    description,
    usageText: formatUsage(usage),
    isOpen: openIds.has(id),
    hasEvents: sorted.length > 0,
    events: sorted.map(event => ({
      text: [clock(event.ts), event.name || event.type, event.status].filter(Boolean).join(' · '),
    })),
  };
}

/**
 * Build declarative step view models for the selected replay frame.
 * Events without a known run stay in a separate group.
 * @param {object} card
 * @param {object} frame
 * @param {boolean} live
 * @param {Set<string>} [openIds]
 */
export function buildProcessStepsModel(card, frame, live, openIds = new Set()) {
  let runs = [...frame.runs].sort((a, b) => a.start - b.start);
  let state = card.paused ? tPortal('chat.goal.status.paused') : card.waiting?.reason
    || (card.needsOwner ? 'Needs decision' : card.blocked ? 'Blocked' : '');
  let steps = [];
  for (let run of runs) {
    let role = [...new Set([run.stage, run.role].filter(Boolean))].join(' / ') || 'Run';
    let duration = run.end && run.end > run.start ? Math.round((run.end - run.start) / 1000) + 's' : '';
    let info = [clock(run.start), duration, run.model, run.effort, run.events.length && '× ' + run.events.length];
    steps.push(buildStep(run.id, role, run.status, run.events, info.filter(Boolean).join(' · '), run.usage, openIds));
  }
  if (frame.events.length) {
    steps.push(buildStep('other', 'Chat events', '', frame.events, '× ' + frame.events.length, null, openIds));
  }
  return {
    cardId: card.id,
    title: card.title || '',
    stateText: live && state ? state : '',
    timestampText: !live ? new Date(frame.at).toLocaleString() : '',
    steps,
  };
}
