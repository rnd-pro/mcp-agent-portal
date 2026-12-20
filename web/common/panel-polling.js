/**
 * Interval work of a panel that runs only while the panel is connected and its layout is not suspended (a hidden
 * workspace, a layout move). The panel loads its own first data; when the work starts again after a pause, each task
 * runs once at once, so a panel shown again is current.
 * The panel forwards its lifecycle: `connect()` from connectedCallback, `disconnect()` from disconnectedCallback,
 * `suspend()` and `resume()` from suspendLayout and resumeLayout.
 */

/**
 * @typedef {object} PollingTask
 * @property {number} everyMs
 * @property {() => unknown} run
 */

/**
 * @param {PollingTask[]} tasks
 */
export function createPanelPolling(tasks) {
  let timers = [];
  let connected = false;
  let suspended = false;
  let startedOnce = false;

  let stop = () => {
    timers.forEach((timer) => clearInterval(timer));
    timers = [];
  };

  let sync = () => {
    let shouldRun = connected && !suspended;
    if (!shouldRun) {
      stop();
      return;
    }
    if (timers.length) return;
    let refresh = startedOnce;
    startedOnce = true;
    timers = tasks.map((task) => {
      if (refresh) task.run();
      return setInterval(task.run, task.everyMs);
    });
  };

  return {
    connect() {
      connected = true;
      sync();
    },
    disconnect() {
      connected = false;
      sync();
    },
    suspend() {
      suspended = true;
      sync();
    },
    resume() {
      suspended = false;
      sync();
    },
    get running() {
      return timers.length > 0;
    },
  };
}
