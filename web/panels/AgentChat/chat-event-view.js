// The chat's run events as the transcript shows them: every stored `role: 'event'` message (src/node/chat-events)
// becomes an `event` part with Portal text (type title, localized summary, class, source, status, time, detail
// labels and links), the run summary of a finished turn gets the effective model line, and a per-chat filter
// keeps all events, one class or none. Detail values are the stored, already redacted values.
import { createTranslator } from 'symbiote-ui/locale';

export const CHAT_EVENT_FILTERS = [
  'all',
  'observed',
  'config',
  'none',
];

const KIND_ICONS = {
  context: 'tune',
  route: 'alt_route',
  model: 'memory',
  subagent: 'smart_toy',
  consultation: 'forum',
  delegation: 'call_split',
  compaction: 'compress',
  resume: 'history',
  wait: 'hourglass_empty',
  pause: 'pause_circle',
  cancel: 'cancel',
  approval: 'gavel',
  quota: 'speed',
  retry: 'replay',
  stage: 'flag',
  owner: 'person',
  audit: 'fact_check',
  intake: 'move_to_inbox',
  memory: 'save',
};

const LINK_KINDS = {
  chatId: 'chat',
  parentChatId: 'chat',
  cardId: 'card',
};

const NOT_REPORTED = 'not reported by the runner';

/** Detail keys whose stored values are codes with Portal text (`value.<key>.<code>`). */
const CODED_DETAILS = new Set([
  'verdict',
  'mode',
]);

/** The main thread's model a run reported, for a run summary that has none (a stopped run). */
const OBSERVED_MODEL = {
  model_observed: d => (d.thread === 'main' ? d.model : null),
  model_changed: d => (d.thread === 'main' ? d.model : null),
  route_violation: d => (Array.isArray(d.actual) && d.actual.length ? d.actual.join(', ') : null),
};

/**
 * Localized summary parameters of the event types whose stored summary is a sentence; the others keep their
 * stored summary (model names, routes, board text).
 */
const SUMMARIES = {
  run_init: d => ({
    key: 'run_init',
    params: {
      model: d.model ?? '-',
      tools: d.tools ?? 0,
      skills: d.skills ?? 0,
      agents: d.agents ?? 0,
      mcpServers: d.mcpServers ?? 0,
    },
  }),
  run_instructions: d => ({
    key: d.localFallback ? 'run_instructions_fallback' : 'run_instructions',
    params: {
      source: d.instructionSource ?? '-',
      channel: d.channel ?? '-',
    },
  }),
  run_preparation: d => ({
    key: 'run_preparation',
    params: {
      role: d.role ?? '-',
      mandatory: d.mandatorySkills?.length ?? 0,
      selected: d.selectedSkills?.length ?? 0,
      optional: d.optionalSkills ?? 0,
      source: d.instructionSource ?? '-',
    },
  }),
  route_requested: d => (d.refused ? {
    key: 'route_requested_refused',
    params: {
      reason: d.reason ?? '-',
    },
  } : {
    key: d.requestedEffort ? 'route_requested_effort' : 'route_requested',
    params: {
      route: d.resourceGroup ?? `${d.provider ?? '-'}/${d.model ?? 'default'}`,
      effort: d.requestedEffort,
    },
  }),
  child_chat: (d, msg) => ({
    key: 'child_chat',
    params: {
      agent: d.agent ?? msg.agent ?? '-',
      name: d.childChat ?? '-',
    },
  }),
  session_resumed: () => ({
    key: 'session_resumed',
    params: {},
  }),
  session_replaced: d => ({
    key: d.reason === 'history_missing' ? 'session_replaced_missing' : 'session_replaced',
    params: {},
  }),
  session_missing: () => ({
    key: 'session_missing',
    params: {},
  }),
  session_compacted: d => ({
    key: 'session_compacted',
    params: {
      budget: d.budgetTokens ?? '?',
    },
  }),
  checkpoint_restored: d => ({
    key: 'checkpoint_restored',
    params: {
      tokens: d.checkpointTokens ?? 0,
    },
  }),
  compaction: d => ({
    key: 'compaction',
    params: {
      trigger: d.trigger ?? '-',
      tokens: d.preTokens ?? '?',
    },
  }),
  api_retry: d => ({
    key: 'api_retry',
    params: {
      attempt: d.attempt ?? '?',
      max: d.maxRetries ?? '?',
    },
  }),
  rate_limit: d => ({
    key: 'rate_limit',
    params: {
      status: d.limitStatus ?? '-',
      window: d.rateLimitType ?? '-',
    },
  }),
  card_wait: (d, msg) => ({
    key: msg.status === 'ended' ? 'card_wait_ended' : 'card_wait',
    params: {
      reason: d.waitReason ?? '-',
    },
  }),
  run_pause: d => ({
    key: d.reachedAt ? 'run_paused' : 'run_pausing',
    params: {},
  }),
  checkpoint_updated: d => ({
    key: 'checkpoint_updated',
    params: {
      seq: d.journalSeq ?? '?',
    },
  }),
  consultation: (d, msg, t) => ({
    key: d.verdict ? 'consultation' : 'consultation_no_verdict',
    params: {
      verdict: t(`value.verdict.${d.verdict}`, {}, d.verdict ?? '-'),
      mode: t(`value.mode.${d.mode}`, {}, d.mode ?? '-'),
    },
  }),
  team_memory_write: d => ({
    key: d.confirmed === false ? 'team_memory_write_unconfirmed' : 'team_memory_write',
    params: {
      path: d.path ?? '-',
    },
  }),
  cancelled: d => (d.actor ? {
    key: 'cancelled_by',
    params: {
      actor: d.actor,
    },
  } : {
    key: 'cancelled',
    params: {},
  }),
};

/**
 * A translator for one render: `t(key, params, fallback)` returns the fallback when the Portal has no text.
 */
function eventTranslator() {
  let translate = createTranslator();
  return (key, params = {}, fallback = '') => {
    let full = `portal.chatEvent.${key}`;
    let text = translate(full, params);
    return text === full ? fallback : text;
  };
}

/**
 * @param {string} key
 * @param {unknown} value
 * @param {Function} t
 * @returns {string}
 */
function detailText(key, value, t) {
  if (value === null || value === undefined || value === '') return '';
  if (CODED_DETAILS.has(key)) return t(`value.${key}.${value}`, {}, String(value));
  if (typeof value === 'boolean') return t(value ? 'value.yes' : 'value.no', {}, String(value));
  if (Array.isArray(value)) return value.filter(item => item !== null && item !== '').join(', ');
  if (value === NOT_REPORTED) return t('value.notReported', {}, value);
  return String(value);
}

/**
 * @param {number} ts
 * @param {string} locale
 */
function timeOf(ts, locale) {
  if (!Number.isFinite(ts)) return {};
  let date = new Date(ts);
  let sameDay = date.toDateString() === new Date().toDateString();
  let options = sameDay
    ? {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }
    : {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    };
  return {
    timeText: new Intl.DateTimeFormat(locale, options).format(date),
    timeIso: date.toISOString(),
  };
}

/**
 * The event part of one stored event.
 * @param {object} msg
 * @param {{chatId?: string|null, t: Function, locale: string}} context
 */
function eventPart(msg, { chatId, t, locale }) {
  let details = msg.details && typeof msg.details === 'object' ? msg.details : {};
  let summary = SUMMARIES[msg.type]?.(details, msg, t);
  let rows = [];
  if (msg.agent && !details.agent) rows.push(['agent', msg.agent]);
  if (msg.taskId) rows.push(['task', String(msg.taskId).slice(0, 8)]);
  for (let [key, value] of Object.entries(details)) rows.push([key, value]);
  let links = Object.entries(msg.links ?? {})
    .filter(([key, id]) => LINK_KINDS[key] && id && id !== chatId)
    .map(([key, id]) => ({
      kind: LINK_KINDS[key],
      id,
      label: t(`link.${key}`, {}, key),
    }));
  let eventClass = msg.class === 'config' ? 'config' : 'observed';
  return {
    type: 'event',
    id: msg.id ?? '',
    title: t(`type.${msg.type}`, {}, msg.type ?? ''),
    text: summary ? t(`summary.${summary.key}`, summary.params, msg.summary ?? '') : msg.summary ?? '',
    status: msg.status ?? '',
    meta: {
      eventClass,
      icon: KIND_ICONS[msg.kind] ?? 'radio_button_checked',
      classLabel: t(`class.${eventClass}`, {}, eventClass),
      sourceLabel: t(`source.${msg.source}`, {}, msg.source ?? ''),
      statusLabel: msg.status ? t(`status.${msg.status}`, {}, msg.status) : '',
      ...timeOf(msg.ts, locale),
      details: rows
        .map(([key, value]) => ({
          label: t(`detail.${key}`, {}, key),
          value: detailText(key, value, t),
        }))
        .filter(row => row.value),
      links,
    },
  };
}

/**
 * The effective model line of a finished turn: the observed model, the requested one, the requested effort
 * (the runner reports no effective effort) and a stop.
 * @param {object} meta the turn's stored run meta
 * @param {string|null} requestedEffort
 * @param {Function} t
 */
function modelChips(meta, requestedEffort, t) {
  let chips = [];
  if (meta.model) {
    chips.push({
      text: t('chip.model', { model: meta.model }, meta.model),
      title: t('chip.modelTitle', {}, ''),
      tone: 'info',
    });
  }
  if (meta.requestedModel) {
    let differs = Boolean(meta.model) && meta.model !== meta.requestedModel;
    chips.push({
      text: t('chip.requested', { model: meta.requestedModel }, meta.requestedModel),
      title: differs ? t('chip.differs', {}, '') : '',
      tone: differs ? 'warn' : 'ok',
    });
  }
  let effective = meta.effectiveEffort ?? null;
  if (requestedEffort || effective) {
    if (requestedEffort) {
      chips.push({
        text: t('chip.effort', { effort: requestedEffort }, requestedEffort),
        title: '',
      });
    }
    // The effective effort is the one the runner reported; a runner that reports none says so.
    let differs = Boolean(requestedEffort && effective && requestedEffort !== effective);
    chips.push(effective ? {
      text: t('chip.effortEffective', { effort: effective }, effective),
      title: differs ? t('chip.effortDiffers', {}, '') : '',
      tone: differs ? 'warn' : 'ok',
    } : {
      text: t('chip.effortNotReported', {}, 'effective effort not reported'),
      title: t('chip.effortNotReportedTitle', {}, ''),
    });
  }
  if (meta.stopped) {
    chips.push({
      text: t('chip.stopped', { reason: meta.stopped }, meta.stopped),
      tone: 'err',
    });
  }
  return chips;
}

/**
 * The transcript form of a chat's messages: event parts with Portal text and the model line of finished turns.
 * Other messages are returned as they are.
 * @param {object[]} messages
 * @param {{chatId?: string|null}} [options]
 * @returns {object[]}
 */
export function describeChatEvents(messages, { chatId = null } = {}) {
  let t = eventTranslator();
  let locale = globalThis.document?.documentElement.lang || 'en';
  let requestedEffort = null;
  let observedModel = null;
  return messages.map((msg) => {
    if (msg?.role === 'event') {
      if (msg.type === 'route_requested') requestedEffort = msg.details?.requestedEffort ?? null;
      observedModel = OBSERVED_MODEL[msg.type]?.(msg.details ?? {}) ?? observedModel;
      return {
        ...msg,
        parts: [eventPart(msg, {
          chatId,
          t,
          locale,
        })],
      };
    }
    if (msg?.role === 'thinking' && msg.done && msg.meta) {
      let chips = modelChips({
        ...msg.meta,
        model: msg.meta.model ?? observedModel,
      }, msg.meta.requestedEffort ?? requestedEffort, t);
      requestedEffort = null;
      observedModel = null;
      return chips.length ? {
        ...msg,
        meta: {
          ...msg.meta,
          chips,
        },
      } : msg;
    }
    return msg;
  });
}

/**
 * @param {string} filter one of CHAT_EVENT_FILTERS
 * @returns {(msg: object) => boolean}
 */
export function chatEventFilter(filter) {
  if (filter === 'none') return () => false;
  if (filter === 'observed' || filter === 'config') return msg => msg.class === filter;
  return () => true;
}

/**
 * The host title of a group of consecutive events.
 * @returns {(count: number, events: object[]) => string}
 */
export function chatEventGroupTitle() {
  let t = eventTranslator();
  return (count, events) => {
    let config = events.filter(event => event.class === 'config').length;
    let observed = count - config;
    if (!config || !observed) return t('group.one', { count }, String(count));
    return t('group.mixed', {
      count,
      observed,
      config,
    }, String(count));
  };
}

/**
 * The composer footer control of the event filter.
 * @param {string} value
 * @returns {object}
 */
export function chatEventFilterControl(value) {
  let t = eventTranslator();
  return {
    id: 'eventFilter',
    kind: 'select',
    icon: 'filter_list',
    label: '',
    title: t('filter.label', {}, 'eventFilter'),
    value,
    priority: 2,
    options: CHAT_EVENT_FILTERS.map(filter => ({
      value: filter,
      label: t(`filter.${filter}`, {}, filter),
    })),
  };
}

/**
 * The UI state path and cache key of a chat's event filter.
 * @param {string} chatId
 */
export function chatEventFilterStore(chatId) {
  return {
    path: `ui/chatEventFilters/${chatId}`,
    cacheKey: `pg-chat-event-filter:${chatId}`,
  };
}
