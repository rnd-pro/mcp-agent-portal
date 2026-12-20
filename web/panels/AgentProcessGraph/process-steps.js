import { tPortal } from '../../common/localization.js';

function element(tag, text) {
  let item = document.createElement(tag);
  item.textContent = text;
  return item;
}

function clock(ts) {
  return new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/**
 * Render the selected replay frame. Events without a known run stay in a separate group.
 * @param {HTMLElement} root
 * @param {object} card
 * @param {object} frame
 * @param {boolean} live
 */
export function renderProcessSteps(root, card, frame, live) {
  let same = root.dataset.card === card.id;
  let scroll = same ? root.scrollTop : 0;
  let open = new Set([...root.querySelectorAll('details[open]')].map(row => row.getAttribute('data-id')));
  let runs = [...frame.runs].sort((a, b) => a.start - b.start);
  let list = document.createElement('ol');
  let header = element('header', card.title);
  let state = card.paused ? tPortal('chat.goal.status.paused') : card.waiting?.reason
    || (card.needsOwner ? 'Needs decision' : card.blocked ? 'Blocked' : '');
  if (live && state) header.append(element('strong', state));
  if (!live) header.append(element('small', new Date(frame.at).toLocaleString()));
  let append = (id, title, status, events, description, usage) => {
    let row = document.createElement('li');
    row.dataset.status = status;
    let group = document.createElement('details');
    group.dataset.id = id;
    group.open = same && open.has(id);
    let label = element('summary', title);
    label.append(element('b', status), element('small', description));
    if (usage) {
      let counts = [['in', usage.input], ['out', usage.output], ['cached', usage.cacheRead]]
        .filter(([, value]) => Number.isFinite(value))
        .map(([name, value]) => name + ' ' + value.toLocaleString());
      if (counts.length) label.append(element('small', counts.join(' · ')));
    }
    group.append(label);
    if (events.length) {
      let body = document.createElement('div');
      for (let event of [...events].sort((a, b) => a.ts - b.ts)) {
        body.append(element('div', [clock(event.ts), event.name || event.type, event.status].filter(Boolean).join(' · ')));
      }
      group.append(body);
    } else label.style.listStyle = 'none';
    row.append(group);
    list.append(row);
  };
  for (let run of runs) {
    let role = [...new Set([run.stage, run.role].filter(Boolean))].join(' / ') || 'Run';
    let duration = run.end && run.end > run.start ? Math.round((run.end - run.start) / 1000) + 's' : '';
    let info = [clock(run.start), duration, run.model, run.effort, run.events.length && '× ' + run.events.length];
    append(run.id, role, run.status, run.events, info.filter(Boolean).join(' · '), run.usage);
  }
  if (frame.events.length) append('other', 'Chat events', '', frame.events, '× ' + frame.events.length);
  root.dataset.card = card.id;
  root.replaceChildren(header, list);
  root.scrollTop = scroll;
}
