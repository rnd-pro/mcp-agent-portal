import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validView, viewOperations } from '../../iso/portal-view.js';

const REPLAY_ITEMS = 96;
const REPLAY_BYTES = 2 * 1024 * 1024;
const RETAIN_MS = 15000;

/**
 * Distinct projections have independent epochs and cursors. A subscriber returning
 * within the replay window can reuse its last authorized snapshot.
 * @param {{graph: Record<string, any>, proxy: Record<string, any>, sources: Record<string, any>}} options
 * @returns {{open: Function, close: Function}}
 */
export function createViewPublisher({ graph, proxy, sources }) {
  let views = new Map();
  // A validator is useful across explicit cancel/open, never across publisher lifetimes.
  let signingKey = randomBytes(32);

  function open(identity, params, resume, deliver, error) {
    if (!Object.hasOwn(sources, params.view)) throw new Error('Unknown view');
    let scope = JSON.stringify([identity, Object.entries(params).sort(([a], [b]) => a.localeCompare(b))]);
    let view = views.get(scope);
    if (!view) {
      if (views.size >= 64) {
        let idle = [...views.values()].find(item => !item.readers.size);
        if (!idle) throw new Error('Too many active views');
        idle.drop();
      }
      let readers = new Set();
      let timer;
      let dispose;
      let started = false;
      let epoch = randomUUID();
      let replay = [];
      let bytes = 0;
      let data;
      let cursor = 0;
      let validator;

      function drop() {
        if (views.get(scope) !== view) return;
        views.delete(scope);
        clearTimeout(timer);
        dispose?.();
        readers.clear();
      }

      function fail(cause) {
        for (let reader of [...readers]) reader.error(cause);
        drop();
      }

      function baseline() {
        let frame = { kind: 'snapshot', epoch, cursor, data };
        if (params.view === 'workspace' && params.board) {
          validator ??= createHmac('sha256', signingKey).update(scope).update(JSON.stringify(data)).digest('base64url');
          return { ...frame, validator };
        }
        return frame;
      }

      function publish(value) {
        if (views.get(scope) !== view) return;
        try {
          // Isolate both a provider's mutable cache and its non-JSON optional fields.
          let next = JSON.parse(JSON.stringify(value));
          if (!validView(params.view, next)) throw new Error('Invalid view projection');
          let ops = data && viewOperations(params.view, data, next, isDeepStrictEqual);
          if (ops && !ops.length) return;
          let base = cursor;
          data = next;
          validator = undefined;
          cursor += 1;
          let payload = ops ? { kind: 'delta', epoch, base, next: cursor, tx: randomUUID(), ops } : baseline();
          if (ops) {
            let size = Buffer.byteLength(JSON.stringify(payload));
            replay.push({ size, payload });
            bytes += size;
            while (replay.length > REPLAY_ITEMS || bytes > REPLAY_BYTES) bytes -= replay.shift().size;
          }
          for (let reader of [...readers]) reader.deliver(payload);
        } catch (cause) {
          fail(cause);
        }
      }

      function attach(reader, position) {
        clearTimeout(timer);
        readers.add(reader);
        if (data) {
          let since = position?.cursor;
          if (position?.epoch === epoch && Number.isSafeInteger(since)
            && since >= (replay[0]?.payload.base ?? cursor) && since <= cursor) {
            for (let entry of replay) {
              if (entry.payload.next > since) reader.deliver(entry.payload);
            }
            reader.deliver({ kind: 'caughtUp', epoch, cursor });
          } else {
            reader.deliver(baseline());
          }
        } else if (!started) {
          started = true;
          try {
            dispose = sources[params.view]({ graph, proxy, params, publish, fail });
            if (!views.has(scope)) dispose?.();
          } catch (cause) {
            fail(cause);
          }
        }
        return (forget = false) => {
          if (!readers.delete(reader) || readers.size) return;
          if (forget || params.view === 'host' || params.view === 'process') drop();
          else timer = setTimeout(drop, RETAIN_MS).unref();
        };
      }

      view = { readers, attach, drop };
      views.set(scope, view);
    }
    // Always (re)build the authorized view. A disconnected reader uses replay instead.
    let candidate = resume?.validator;
    if (!candidate || resume.epoch !== undefined || resume.cursor !== undefined) {
      return view.attach({ deliver, error }, resume);
    }
    return view.attach({
      error,
      deliver(frame) {
        let match = frame.kind === 'snapshot' && candidate && frame.validator === candidate;
        candidate = null;
        deliver(match ? { kind: 'confirmed', epoch: frame.epoch, cursor: frame.cursor, validator: frame.validator } : frame);
      },
    });
  }

  return {
    open,
    close() {
      for (let view of views.values()) view.drop();
    },
  };
}
