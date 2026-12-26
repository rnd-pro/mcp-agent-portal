import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./conversation-packer.js', import.meta.url));
// Longer than the largest conversation takes. A process that hangs would hold up the cleanup for good.
const JOB_MS = 15 * 60_000;

/**
 * The process that packs conversations, so that neither their memory nor their work is the Portal's. It ends with the
 * Portal: without the channel to its parent it exits. It can be killed at any time; the next pass clears up.
 *
 * @param {import('../../../packages/agent-pool-mcp/src/runner/conversation-archive.js').Folders} folders
 * @param {AbortSignal} [signal]
 */
export function startPacker(folders, signal) {
  let child = fork(SCRIPT, [], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  /** @type {{resolve: Function, reject: Function, mayRemove?: () => Promise<object|boolean|null>}|null} */
  let job = null;
  let ended = null;

  function end(reason) {
    ended ??= new Error(`The packing process has ended (${reason})`);
    job?.reject(ended);
    job = null;
  }

  function send(message) {
    // The end of the process is reported by its own event.
    if (child.connected) child.send(message, () => {});
  }

  function stop() {
    child.kill('SIGKILL');
  }

  child.on('error', error => end(error.message));
  child.on('exit', (code, exitSignal) => {
    signal?.removeEventListener('abort', stop);
    end(exitSignal ?? `exit code ${code}`);
  });
  child.on('message', async (message) => {
    if (message.type === 'ask') {
      let value = await job?.mayRemove?.().catch((error) => {
        console.error(`[workspace-lifecycle] the owners of a conversation cannot be read: ${error.message}`);
        return false;
      });
      send({
        type: 'answer',
        value: value || false,
      });
      return;
    }
    let current = job;
    job = null;
    if (message.error) current?.reject(new Error(message.error));
    else current?.resolve(message.result);
  });
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();

  function run(message, mayRemove) {
    if (ended) return Promise.reject(ended);
    return new Promise((resolve, reject) => {
      let timer = setTimeout(stop, JOB_MS);
      let settle = action => (value) => {
        clearTimeout(timer);
        action(value);
      };
      job = {
        resolve: settle(resolve),
        reject: settle(reject),
        mayRemove,
      };
      send({
        ...message,
        folders,
      });
    });
  }

  return {
    pid: child.pid,
    get ended() {
      return Boolean(ended);
    },
    stop,
    /** @returns {Promise<void>} when the process has ended */
    async finish() {
      if (ended) return;
      let exited = new Promise(resolve => child.once('exit', resolve));
      if (child.connected) child.disconnect();
      await exited;
    },
    /** @returns {Promise<{sessionId: string, error: string}[]>} the sessions of which files had to make way */
    clear: () => run({ type: 'clear' }),
    /**
     * @param {import('../../../packages/agent-pool-mcp/src/runner/conversation-archive.js').Conversation} conversation
     * @param {() => Promise<object|boolean|null>} mayRemove an object goes into the record of the archive as `packedFor`
     * @returns {Promise<import('../../../packages/agent-pool-mcp/src/runner/conversation-archive.js').PackResult>}
     */
    pack: (conversation, mayRemove) => run({
      type: 'pack',
      conversation,
    }, mayRemove),
  };
}
