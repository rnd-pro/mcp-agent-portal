import childProcess from 'node:child_process';
import EventEmitter from 'node:events';
import { mock } from 'node:test';

/**
 * @typedef {import('node:test').Mock<(...args: any[]) => any>} MockFunction
 * @typedef {EventEmitter & {
 *   stdin: EventEmitter & {write: MockFunction, end: MockFunction},
 *   stdout: EventEmitter,
 *   stderr: EventEmitter,
 *   kill: MockFunction,
 * }} MockChild
 * @typedef {{method: string, id?: number, params?: {cursor?: string}}} CatalogRequest
 */

/**
 * Build a Codex catalog entry with optional field overrides for schema checks.
 * @param {string} id
 * @param {Record<string, unknown>} [overrides]
 * @returns {object}
 */
export function modelFixture(id, overrides = {}) {
  return {
    id,
    model: id,
    displayName: id.toUpperCase(),
    description: `${id} description`,
    hidden: false,
    isDefault: false,
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Low reasoning' },
      { reasoningEffort: 'high', description: 'High reasoning' },
    ],
    defaultReasoningEffort: 'low',
    serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Priority lane' }],
    defaultServiceTier: null,
    inputModalities: ['text', 'image'],
    supportsPersonality: false,
    ...overrides,
  };
}

/**
 * Simulate a child whose stdin receives one JSON request per write.
 * @param {(message: CatalogRequest, child: MockChild) => void} [onWrite]
 * @returns {MockChild}
 */
export function mockProcess(onWrite = () => {}) {
  let processHandle = /** @type {MockChild} */ (new EventEmitter());
  processHandle.stdin = /** @type {MockChild['stdin']} */ (new EventEmitter());
  processHandle.stdin.write = mock.fn(chunk => onWrite(JSON.parse(chunk.toString()), processHandle));
  processHandle.stdin.end = mock.fn();
  processHandle.stdout = new EventEmitter();
  processHandle.stderr = new EventEmitter();
  processHandle.kill = mock.fn();
  return processHandle;
}

/**
 * Deliver an app-server response on a later tick so a reader must await discovery.
 * @param {{stdout: EventEmitter}} processHandle
 * @param {object} value
 * @returns {void}
 */
export function emitJson(processHandle, value) {
  process.nextTick(() => processHandle.stdout.emit('data', `${JSON.stringify(value)}\n`));
}

/**
 * Replace spawn with a two-page catalog, including a hidden model and a status notification.
 * @param {{generation?: number, writes?: CatalogRequest[]}} [options]
 * @returns {MockFunction}
 */
export function installCatalogSpawn({ generation = 1, writes = [] } = {}) {
  return mock.method(childProcess, 'spawn', () => mockProcess((request, processHandle) => {
    writes.push(request);
    if (request.method === 'initialize') {
      emitJson(processHandle, { id: request.id, result: { userAgent: 'Codex' } });
      emitJson(processHandle, { method: 'remoteControl/status/changed', params: { status: 'disconnected' } });
      return;
    }
    if (request.method !== 'model/list') return;
    let firstPage = !request.params?.cursor;
    emitJson(processHandle, {
      id: request.id,
      result: {
        data: firstPage
          ? [modelFixture(`gpt-sol-${generation}`, { isDefault: true })]
          : [
            modelFixture(`gpt-luna-${generation}`, { serviceTiers: [] }),
            modelFixture('codex-auto-review', { hidden: true, serviceTiers: [] }),
          ],
        nextCursor: firstPage ? 'page-2' : null,
      },
    });
  }));
}
