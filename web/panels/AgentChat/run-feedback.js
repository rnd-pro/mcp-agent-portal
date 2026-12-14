import { tPortal } from '../../common/localization.js';
import '../../common/async-feedback-locales.js';

/**
 * @typedef {'run' | 'connection' | 'timeout'} RunFailureReason
 */

const NOTICES = {
  run: {
    failedKey: 'chat.runFailed',
    detailKey: 'chat.runFailedDetail',
    retry: false,
  },
  connection: {
    failedKey: 'chat.connectionLost',
    detailKey: 'chat.reloadToFollow',
    retry: true,
  },
  timeout: {
    failedKey: 'chat.resumeTimedOut',
    detailKey: 'chat.reloadToFollow',
    retry: true,
  },
};

/**
 * What the chat shows when a run ends without an answer: a failed run keeps the server's text; a lost connection
 * or a resume timeout offers Retry, which reloads the chat and follows the task again if it still runs.
 * @param {RunFailureReason | undefined} reason
 * @param {string} [serverText]
 * @returns {{ failedKey: string, detail: string, retry: boolean }}
 */
export function runFailureNotice(reason, serverText = '') {
  let notice = NOTICES[reason] || NOTICES.run;
  return {
    failedKey: notice.failedKey,
    detail: serverText || tPortal(notice.detailKey),
    retry: notice.retry,
  };
}
