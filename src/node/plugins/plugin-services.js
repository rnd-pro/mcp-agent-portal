/**
 * Services plugins provide to each other (the Google Workspace integration to the tracker queue, for example).
 * A plugin declares `provides: ['name']` and calls `scope.provide(name, value)` in init; a consumer declares
 * `inject: ['name']` and starts only once every injected service is there. A provision lasts for the providing
 * plugin's lifetime.
 */
export function createServiceRegistry() {
  /** @type {Map<string, unknown>} */
  let services = new Map();
  return {
    /**
     * @param {string} name
     * @returns {any}
     */
    get(name) {
      return services.get(name);
    },
    /** @param {string} name */
    has(name) {
      return services.has(name);
    },
    /**
     * @param {string} name
     * @param {unknown} value
     * @returns {() => void} withdraws the service
     */
    provide(name, value) {
      if (services.has(name)) throw new Error(`Plugin service "${name}" is already provided.`);
      services.set(name, value);
      return () => {
        if (services.get(name) === value) services.delete(name);
      };
    },
  };
}

/** The backend's service registry (routes reach plugin services through it too). */
export const pluginServices = createServiceRegistry();

/**
 * The per-plugin scope passed to `init(portalAPI, config, scope)`: services, provisions and lifetime effects
 * (disposers run in reverse order after the plugin's `destroy`).
 * @param {ReturnType<typeof createServiceRegistry>} services
 */
export function createPluginScope(services) {
  /** @type {Array<() => unknown>} */
  let effects = [];
  return {
    services,
    /**
     * @param {() => unknown} dispose
     * @returns {() => unknown}
     */
    effect(dispose) {
      effects.push(dispose);
      return dispose;
    },
    /**
     * @param {string} name
     * @param {unknown} value
     */
    provide(name, value) {
      return this.effect(services.provide(name, value));
    },
    async dispose() {
      for (let dispose of effects.reverse()) {
        try {
          await dispose();
        } catch (error) {
          console.error(`[PluginLoader] plugin effect cleanup failed: ${error.message}`);
        }
      }
      effects = [];
    },
  };
}
