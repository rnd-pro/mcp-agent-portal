import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { applyBatch, checksum, journalBatch, sessionControl, settledChat } from './session-projection.js';

function writeAtomic(file, value) {
  let tmp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flush: true });
  fs.renameSync(tmp, file);
}

function read(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sameHistory(stored, chat) {
  return checksum(settledChat(stored)) === checksum(settledChat(chat));
}

/** Each segment contains one append or replacement transaction, including its optional command
 * receipt. An installed pending segment has committed. Before accepting another write, finish
 * its rollback projection and seal it. An orphan temporary file never committed.
 */
export class SessionJournal {
  /**
   * @param {string} directory chat files of the selected profile
   * @param {{guard?: () => boolean, checkpoint?: (phase: string) => void, cacheLimit?: number}} [options]
   */
  constructor(directory, { guard = () => true, checkpoint, cacheLimit = 50 } = {}) {
    this.directory = directory;
    this.root = path.join(directory, '.sessions');
    this.guard = guard;
    this.checkpoint = checkpoint;
    this.cache = new Map();
    this.cacheLimit = Math.max(1, cacheLimit);
  }

  /**
   * @param {string} chatId
   * @returns {Record<string, string>}
   */
  paths(chatId) {
    if (typeof chatId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(chatId)) throw new Error('Invalid chat identity.');
    let folder = path.join(this.root, chatId);
    return {
      folder, file: path.join(this.directory, chatId + '.json'),
      pending: path.join(folder, 'pending'), legacy: path.join(folder, 'legacy'),
    };
  }

  /** @returns {void} */
  requireWriter() {
    if (!this.guard()) throw new Error('Session writer no longer owns this profile.');
  }

  /** @returns {void} */
  recover() {
    if (!fs.existsSync(this.root)) return;
    for (let id of fs.readdirSync(this.root)) {
      if (fs.existsSync(this.paths(id).pending)) this.open(id);
    }
  }

  // The old writer records a change of authority before accepting work on rollback.
  /**
   * @param {string} chatId
   * @returns {void}
   */
  resumeLegacy(chatId) {
    if (!fs.existsSync(this.root)) return;
    let files = this.paths(chatId);
    if (!fs.existsSync(files.folder)) return;
    this.requireWriter();
    if (fs.existsSync(files.pending)) this.open(chatId);
    if (!fs.existsSync(files.legacy)) writeAtomic(files.legacy, true);
    this.cache.delete(chatId);
  }

  /**
   * @param {string} chatId
   * @returns {void}
   */
  forget(chatId) {
    this.requireWriter();
    this.cache.delete(chatId);
    fs.rmSync(this.paths(chatId).folder, { force: true, recursive: true });
  }

  /**
   * @param {Record<string, string>} files
   * @param {Record<string, any>} state
   * @param {Record<string, any>} batch
   * @param {boolean} [imported]
   * @returns {void}
   */
  seal(files, state, batch, imported = false) {
    let first = batch.events[0].seq;
    let segment = path.join(files.folder, String(first).padStart(16, '0') + '.json');
    if (fs.existsSync(segment)) throw new Error('Conflicting session journal segment.');
    if (imported) {
      writeAtomic(segment, batch);
      return;
    }
    writeAtomic(files.file, state.chat);
    this.checkpoint?.('projected');
    fs.renameSync(files.pending, segment);
  }

  /**
   * @param {string} chatId
   * @param {boolean} [create]
   * @returns {Record<string, any>|null}
   */
  open(chatId, create = false) {
    let cached = this.cache.get(chatId);
    if (cached) return cached;
    let files = this.paths(chatId);
    let pending = fs.existsSync(files.pending) ? read(files.pending) : null;
    let legacy = fs.existsSync(files.legacy);
    let chat = fs.existsSync(files.file) ? read(files.file) : null;
    if (!chat && !pending && !create) return null;
    if (chat && chat.id !== chatId) throw new Error('Chat identity mismatch.');
    let segments = fs.existsSync(files.folder)
      ? fs.readdirSync(files.folder).filter(name => name.endsWith('.json')).sort() : [];
    let state = {
      chatId, sessionId: null, events: [], chat: null, positions: [], hash: null,
      receipts: new Map(), outcomes: new Map(), lastRunId: null,
    };
    for (let name of segments) {
      let batch = read(path.join(files.folder, name));
      state.sessionId ??= batch.sessionId;
      applyBatch(state, batch);
    }
    state.sessionId ??= pending?.sessionId ?? randomUUID();
    if (pending) {
      this.requireWriter();
      applyBatch(state, pending);
      this.seal(files, state, pending);
      chat = state.chat;
    }
    if (chat && (!state.chat || legacy)) {
      this.requireWriter();
      this.append(state, chat, null, true);
      if (legacy) fs.unlinkSync(files.legacy);
    }
    if (chat && !sameHistory(state.chat, chat)) throw new Error('Session journal and rollback history diverged.');
    this.cache.set(chatId, state);
    if (this.cache.size > this.cacheLimit) this.cache.delete(this.cache.keys().next().value);
    return state;
  }

  /**
   * @param {Record<string, any>} state
   * @param {Record<string, any>} chat
   * @param {Record<string, any>|null} [receipt]
   * @param {boolean} [imported]
   * @param {string|null} [controlChange]
   * @returns {Record<string, any>[]}
   */
  append(state, chat, receipt = null, imported = false, controlChange = null) {
    this.requireWriter();
    let files = this.paths(state.chatId);
    let batch = journalBatch(state, chat, receipt, controlChange);
    if (!batch) return [];
    try {
      fs.mkdirSync(files.folder, { recursive: true, mode: 0o700 });
      if (fs.existsSync(files.pending)) throw new Error('Session rollback projection needs recovery.');
      this.checkpoint?.('prepared');
      if (!imported) writeAtomic(files.pending, batch);
      this.checkpoint?.('committed');
      let headers = applyBatch(state, batch);
      this.seal(files, state, batch, imported);
      return headers;
    } catch (error) {
      this.cache.delete(state.chatId);
      throw error;
    }
  }

  /**
   * @param {Record<string, any>} chat
   * @param {Record<string, any>|null} [receipt]
   * @param {string|null} [controlChange]
   * @returns {Record<string, any>[]}
   */
  write(chat, receipt = null, controlChange = null) {
    let state = this.open(chat.id, true);
    return this.append(state, chat, receipt, false, controlChange);
  }

  /**
   * @param {Record<string, any>} graph
   * @param {string} chatId
   * @param {number} [fromSeq]
   * @param {number} [limit]
   * @returns {Record<string, any>|null}
   */
  follow(graph, chatId, fromSeq = 1, limit = 128) {
    let state = this.open(chatId);
    if (!state) return null;
    if (!Number.isSafeInteger(fromSeq) || fromSeq < 1 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('Invalid session cursor.');
    }
    let events = state.events.slice(fromSeq - 1, fromSeq - 1 + Math.min(128, limit));
    return { chatId, sessionId: state.sessionId, events, control: sessionControl(state, graph) };
  }
}

/**
 * Offline shadow rebuild. Source files are never rewritten, even after an interrupted import.
 * @param {string} directory
 * @returns {Array<{sessionId: string, lastJournalSeq: number, checksum: string}>}
 */
export function rebuildSessions(directory) {
  let journal = new SessionJournal(directory);
  let report = [];
  for (let name of fs.readdirSync(directory).filter(file => file.endsWith('.json'))) {
    let id = name.slice(0, -5);
    let files = journal.paths(id);
    if (fs.existsSync(files.pending)) throw new Error('Recover pending session before offline rebuild.');
    let chat = read(files.file);
    if (chat.id !== id) throw new Error('Chat identity mismatch.');
    journal.open(id);
    journal.cache.delete(id);
    let state = journal.open(id);
    if (!sameHistory(state.chat, chat)) throw new Error('Session import parity check failed.');
    report.push({ sessionId: state.sessionId, lastJournalSeq: state.events.length, checksum: checksum(state.chat) });
  }
  return report;
}
