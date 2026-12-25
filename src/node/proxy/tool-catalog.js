// The tools the connected servers list. A start reads what is known now; servers are asked when they connect, when they
// report a change and when their listing is old.
import { isPublicMcpToolServer, listedTools } from './mcp-tool-visibility.js';

const FRESH_MS = 10_000;
// Counted once per connection, from the first request: a server that stays silent holds nobody up again.
const FIRST_LISTING_MS = 250;
const LIST_CHANGED = 'notifications/tools/list_changed';

/**
 * @typedef {object} Listing
 * @property {object[]} tools the last answer, kept while the server is silent or down
 * @property {boolean} current the last request on this connection was answered
 * @property {object|null|undefined} connection the process or socket that was asked
 * @property {number} firstAskedAt
 * @property {number} askedAt
 * @property {Promise<void>|null} request
 */

export class ToolCatalog {
  #proxy;
  /** @type {Map<string, Listing>} */
  #listings = new Map();

  constructor(proxyManager) {
    this.#proxy = proxyManager;
  }

  /** Ask servers as they connect and as they report a change. */
  watch() {
    this.#proxy.onServerConnected = name => this.#changed(name);
    this.#proxy.addMultiplexerCallback((name, msg) => {
      if (msg.method === LIST_CHANGED) this.#changed(name);
    });
  }

  #names() {
    return [...this.#proxy.servers.keys()].filter(isPublicMcpToolServer);
  }

  #connectionOf(name) {
    return this.#proxy.servers.get(name)?.process ?? null;
  }

  // Only a server's first request sets its place, which decides the owner of a name two servers share.
  #listingOf(name) {
    if (!this.#listings.has(name)) {
      this.#listings.set(name, {
        tools: [],
        current: false,
        connection: undefined,
        firstAskedAt: 0,
        askedAt: 0,
        request: null,
      });
    }
    return this.#listings.get(name);
  }

  #changed(name) {
    if (!isPublicMcpToolServer(name)) return;
    // An answer already on its way may have been written before the change.
    Promise.resolve(this.#listings.get(name)?.request).then(() => this.#ask(name));
  }

  async #request(name) {
    try {
      return listedTools(await this.#proxy.requestFromChild(name, 'tools/list', {}));
    } catch {
      return null;
    }
  }

  /**
   * @param {string} name
   * @returns {Promise<void>} settles with the answer, or when the request fails
   */
  #ask(name) {
    let listing = this.#listingOf(name);
    let connection = this.#connectionOf(name);
    let reconnected = listing.connection !== connection;
    if (listing.request && !reconnected) return listing.request;
    listing.askedAt = Date.now();
    if (reconnected) {
      listing.connection = connection;
      listing.firstAskedAt = listing.askedAt;
      listing.current = false;
    }
    let request = this.#request(name).then((tools) => {
      if (listing.request !== request) return;
      listing.request = null;
      listing.current = Boolean(tools);
      // The request itself may have started the server again.
      listing.connection = this.#connectionOf(name);
      if (tools) listing.tools = tools;
    });
    listing.request = request;
    return request;
  }

  #isFresh(name) {
    let listing = this.#listings.get(name);
    return Boolean(listing) && !listing.request && listing.connection === this.#connectionOf(name)
      && Date.now() - listing.askedAt < FRESH_MS;
  }

  #isCurrent(name) {
    let listing = this.#listings.get(name);
    let connection = this.#connectionOf(name);
    return Boolean(connection && listing?.current && listing.connection === connection);
  }

  /**
   * Ask the servers and wait for their answers.
   * @param {object} [options]
   * @param {boolean} [options.onlyOld] leave out servers asked a moment ago
   * @returns {Promise<void>}
   */
  async refresh({ onlyOld = false } = {}) {
    await Promise.all(this.#names().filter(name => !onlyOld || !this.#isFresh(name)).map(name => this.#ask(name)));
  }

  /** @returns {Array<{tool: any, server: string}>} the known tools, in the order the servers were first asked */
  entries() {
    return [...this.#listings]
      .filter(([server]) => this.#proxy.servers.has(server))
      .flatMap(([server, listing]) => listing.tools.map(tool => ({
        tool,
        server,
      })));
  }

  /**
   * What is known now, for a start that must not wait: old listings are renewed in the background, and only a server
   * that has just connected gets a moment. A server that is down, silent or not yet listed again is in `failed`.
   * @returns {Promise<{tools: any[], failed: string[]}>}
   */
  async snapshot() {
    let waiting = [];
    let limit = 0;
    for (let name of this.#names()) {
      if (!this.#connectionOf(name) || this.#isFresh(name)) continue;
      let request = this.#ask(name);
      let { current, firstAskedAt } = this.#listingOf(name);
      let left = firstAskedAt + FIRST_LISTING_MS - Date.now();
      if (current || left <= 0) continue;
      waiting.push(request);
      limit = Math.max(limit, left);
    }
    if (waiting.length) await settledWithin(waiting, limit);
    return {
      tools: this.entries().map(({ tool }) => tool),
      failed: this.#names().filter(name => !this.#isCurrent(name)),
    };
  }
}

async function settledWithin(requests, limit) {
  let timer;
  await Promise.race([
    Promise.all(requests),
    new Promise((resolve) => {
      timer = setTimeout(resolve, limit);
    }),
  ]);
  clearTimeout(timer);
}

/** @type {WeakMap<object, ToolCatalog>} */
let catalogs = new WeakMap();

/**
 * @param {object} proxyManager
 * @returns {ToolCatalog}
 */
export function toolCatalogOf(proxyManager) {
  if (!catalogs.has(proxyManager)) catalogs.set(proxyManager, new ToolCatalog(proxyManager));
  return catalogs.get(proxyManager);
}
