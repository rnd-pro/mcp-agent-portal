import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureLocalization, resetLocalization } from 'symbiote-ui/locale';
import { buildChatMessageItems } from 'symbiote-ui/chat/message-model.js';
import { PORTAL_LOCALE_MESSAGES } from '../../web/common/portal-locales.js';
import {
  chatEventFilter,
  chatEventGroupTitle,
  describeChatEvents,
} from '../../web/panels/AgentChat/chat-event-view.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EVENTS_DIR = path.join(ROOT, 'src/node/chat-events');
const PREFIX = 'portal.chatEvent.';

/**
 * The top-level keys of every `details: {...}` literal of a builder source.
 * @param {string} source
 */
function detailKeysOf(source) {
  let keys = new Set();
  for (let match of source.matchAll(/details: \{/g)) {
    let depth = 0;
    let body = source.slice(match.index + match[0].length);
    for (let line of body.split('\n')) {
      if (depth === 0 && /^\s*\}/.test(line)) break;
      let key = depth === 0 ? line.match(/^\s*([A-Za-z_]\w*)\s*[:,]/) : null;
      if (key) keys.add(key[1]);
      depth += (line.match(/[{([]/g) || []).length - (line.match(/[})\]]/g) || []).length;
    }
  }
  return keys;
}

function builderSources() {
  return fs.readdirSync(EVENTS_DIR)
    .filter(name => name.endsWith('.js'))
    .map(name => fs.readFileSync(path.join(EVENTS_DIR, name), 'utf8'));
}

function eventMessage(fields) {
  return {
    role: 'event',
    class: 'observed',
    kind: 'route',
    source: 'claude-code',
    ts: Date.UTC(2026, 11, 13, 10, 0, 0),
    ...fields,
  };
}

describe('chat event view', () => {
  beforeEach(() => {
    resetLocalization();
  });

  it('labels extra usage as reported, with the charge not confirmed, in every language', () => {
    let labels = {
      en: /Reported extra usage \(charge not confirmed\)/,
      ru: /списание не подтверждено/,
      es: /cargo no confirmado/,
    };
    for (let [locale, label] of Object.entries(labels)) {
      assert.match(PORTAL_LOCALE_MESSAGES[locale][`${PREFIX}detail.usingOverage`], label);
    }
  });

  it('tells in every language that a saved conversation is missing, before and after the new start', () => {
    for (let locale of ['en', 'ru', 'es']) {
      configureLocalization({
        locale,
        messages: PORTAL_LOCALE_MESSAGES,
      });
      let texts = [
        {
          type: 'session_missing',
        },
        {
          type: 'session_replaced',
          details: {
            reason: 'history_missing',
          },
        },
      ].map(fields => describeChatEvents([eventMessage(fields)]));
      assert.ok(JSON.stringify(texts[0]).includes(PORTAL_LOCALE_MESSAGES[locale][`${PREFIX}summary.session_missing`]), locale);
      assert.ok(JSON.stringify(texts[1]).includes(PORTAL_LOCALE_MESSAGES[locale][`${PREFIX}summary.session_replaced_missing`]), locale);
    }
  });

  it('has text in every language for each event type and detail key the builders store', () => {
    let sources = builderSources();
    let types = new Set();
    for (let source of sources) {
      for (let match of source.matchAll(/type: (?:[^?\n]+\? )?'([a-z_]+)'(?: : '([a-z_]+)')?/g)) {
        types.add(match[1]);
        if (match[2]) types.add(match[2]);
      }
    }
    let details = new Set(sources.flatMap(source => [...detailKeysOf(source)]));
    let settings = fs.readFileSync(path.join(EVENTS_DIR, 'config-events.js'), 'utf8')
      .match(/const SETTINGS_KEYS = \[([^\]]+)\]/)[1]
      .match(/'([^']+)'/g)
      .map(key => key.slice(1, -1));
    for (let key of settings) {
      details.add(key);
      details.add(`${key}Previous`);
    }
    assert.ok(types.has('model_changed') && types.has('rate_limit') && types.has('checkpoint_updated'));
    assert.ok(details.has('requestedEffort') && details.has('waitReason'));
    for (let locale of ['en', 'ru', 'es']) {
      let messages = PORTAL_LOCALE_MESSAGES[locale];
      let missing = [
        ...[...types].map(type => `${PREFIX}type.${type}`),
        ...[...details].map(key => `${PREFIX}detail.${key}`),
      ].filter(key => !messages[key]);
      assert.deepEqual(missing, [], `${locale} misses event text`);
    }
  });

  it('describes stored events with Portal text, keeps their order and leaves other messages unchanged', () => {
    configureLocalization({
      messages: PORTAL_LOCALE_MESSAGES,
      locale: 'ru',
    });
    let user = {
      role: 'user',
      text: 'hello',
    };
    let messages = [
      user,
      eventMessage({
        id: 'event-1',
        seq: 1,
        class: 'config',
        type: 'route_requested',
        source: 'portal',
        summary: 'Requested claude/opus, effort high (requested)',
        details: {
          provider: 'claude',
          model: 'opus',
          requestedEffort: 'high',
          effectiveEffort: 'not reported by the runner',
          refused: false,
        },
        links: {
          chatId: 'chat-a',
        },
      }),
      eventMessage({
        id: 'event-2',
        seq: 2,
        type: 'model_changed',
        summary: 'opus -> sonnet',
        status: 'differs',
        details: {
          model: 'sonnet',
          previous: 'opus',
          requested: 'opus',
          matchesRequested: false,
        },
        links: {
          chatId: 'chat-a',
          parentChatId: 'chat-parent',
        },
      }),
      {
        role: 'thinking',
        done: true,
        meta: {
          model: 'sonnet',
          requestedModel: 'opus',
        },
      },
    ];
    let described = describeChatEvents(messages, { chatId: 'chat-a' });
    assert.equal(described[0], user);
    let route = described[1].parts[0];
    assert.equal(route.title, 'Запрошен маршрут');
    assert.equal(route.text, 'Запрошено claude/opus, усилие high (запрошено)');
    assert.equal(route.meta.eventClass, 'config');
    assert.equal(route.meta.sourceLabel, 'Портал');
    assert.deepEqual(route.meta.links, []);
    assert.ok(route.meta.details.some(row => row.label === 'Фактическое усилие' && row.value === 'исполнитель не сообщает'));
    let model = described[2].parts[0];
    assert.equal(model.title, 'Смена модели');
    assert.equal(model.meta.statusLabel, 'отличается');
    assert.deepEqual(model.meta.links.map(link => `${link.kind}:${link.id}`), ['chat:chat-parent']);
    assert.ok(model.meta.details.some(row => row.label === 'Совпадает с запросом' && row.value === 'нет'));
    let chips = described[3].meta.chips.map(chip => `${chip.text}|${chip.tone ?? ''}`);
    assert.deepEqual(chips, [
      'модель sonnet|info',
      'запрошено opus|warn',
      'усилие high (запрошено)|',
      'фактическое усилие не сообщено|',
    ]);

    let { items } = buildChatMessageItems(described, {
      eventFilter: chatEventFilter('all'),
      eventGroupTitle: chatEventGroupTitle(),
    });
    assert.deepEqual(items.map(item => item.role), ['user', 'event', 'thinking']);
    assert.equal(items[1].eventGroupTitle, 'Событий: 2, наблюдений 1, конфигурации 1');
    assert.deepEqual(items[1].parts.map(part => part.id), ['event-1', 'event-2']);

    let observed = buildChatMessageItems(described, { eventFilter: chatEventFilter('observed') }).items;
    assert.deepEqual(observed[1].parts.map(part => part.id), ['event-2']);
    let none = buildChatMessageItems(described, { eventFilter: chatEventFilter('none') }).items;
    assert.deepEqual(none.map(item => item.role), ['user', 'thinking']);
  });

  it('shows the model a stopped run reported against the requested one', () => {
    configureLocalization({
      messages: PORTAL_LOCALE_MESSAGES,
      locale: 'en',
    });
    let described = describeChatEvents([
      eventMessage({
        id: 'event-3',
        type: 'route_violation',
        source: 'agent-pool',
        status: 'stopped',
        details: {
          reason: 'model_unauthorized',
          requested: 'fixture-small',
          actual: ['fixture-large'],
          stopped: true,
        },
      }),
      {
        role: 'thinking',
        done: true,
        meta: {
          requestedModel: 'fixture-small',
          stopped: 'model_unauthorized',
        },
      },
    ]);
    assert.deepEqual(described[1].meta.chips.map(chip => `${chip.text}|${chip.tone}`), [
      'model fixture-large|info',
      'requested fixture-small|warn',
      'stopped: model_unauthorized|err',
    ]);
  });

  it('never shows values the stored event does not carry', () => {
    configureLocalization({
      messages: PORTAL_LOCALE_MESSAGES,
      locale: 'en',
    });
    let described = describeChatEvents([
      eventMessage({
        id: 'event-9',
        type: 'run_instructions',
        class: 'config',
        source: 'agent-pool',
        summary: 'Instructions passed: team-memory',
        details: {
          instructionSource: 'team-memory',
          channel: 'append-system-prompt',
          teamInstructionsChars: 1200,
        },
      }),
    ]);
    assert.deepEqual(described[0].parts[0].meta.details.map(row => row.value), [
      'team-memory',
      'append-system-prompt',
      '1200',
    ]);
    assert.equal(described[0].parts[0].text, 'Source team-memory, channel append-system-prompt');
  });
  it('shows consultation and Team Memory write rows with Portal text in every language', () => {
    let messages = [
      eventMessage({
        id: 'event-20',
        kind: 'consultation',
        type: 'consultation',
        source: 'agent-pool',
        status: 'done',
        taskId: 'task-fixture-0001',
        summary: 'Consultation (review): verdict SUGGEST_CHANGES',
        details: {
          consultationTask: 'c0ffee00',
          verdict: 'SUGGEST_CHANGES',
          mode: 'review',
          provider: 'claude',
          model: 'claude-sonnet-5',
          tier: null,
          totalTokens: 1234,
        },
      }),
      eventMessage({
        id: 'event-21',
        kind: 'memory',
        type: 'team_memory_write',
        source: 'portal',
        status: 'unconfirmed',
        summary: 'skills/fixture/notes.md: the write is not confirmed',
        details: {
          path: 'skills/fixture/notes.md',
          tool: 'google_docs_update_doc',
          previousRevision: '7',
          revision: null,
          confirmed: false,
        },
      }),
    ];
    let expected = {
      en: ['Consultation', 'Verdict: suggests changes, mode review', 'suggests changes', 'Team Memory updated', 'skills/fixture/notes.md: the write is not confirmed', 'not confirmed'],
      ru: ['Консультация', 'Вердикт: предложены изменения, режим проверка', 'предложены изменения', 'Командная память обновлена', 'skills/fixture/notes.md: запись не подтверждена', 'не подтверждено'],
      es: ['Consulta', 'Veredicto: sugiere cambios, modo revisión', 'sugiere cambios', 'Memoria del equipo actualizada', 'skills/fixture/notes.md: la escritura no está confirmada', 'sin confirmar'],
    };
    for (let [locale, texts] of Object.entries(expected)) {
      configureLocalization({
        messages: PORTAL_LOCALE_MESSAGES,
        locale,
      });
      let [consultation, write] = describeChatEvents(messages).map(message => message.parts[0]);
      let verdictRow = consultation.meta.details.find(row => row.value === texts[2]);
      assert.deepEqual([
        consultation.title,
        consultation.text,
        verdictRow?.value,
        write.title,
        write.text,
        write.meta.statusLabel,
      ], texts, locale);
      assert.equal(consultation.meta.icon, 'forum');
      assert.equal(write.meta.icon, 'save');
      assert.equal(consultation.meta.details.length, 7, 'task and six consultation details; the absent tier is not shown');
      assert.deepEqual(write.meta.details.map(row => row.value).slice(0, 3), [
        'skills/fixture/notes.md',
        'google_docs_update_doc',
        '7',
      ]);
    }
  });
});
