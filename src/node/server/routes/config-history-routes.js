import { configBackups, confirmConfigRollback, previewConfigRollback } from '../../ops/config-file.js';
import { describeVersions, restoreConsequences } from '../../ops/config-history.js';
import { markVerdict } from '../caller-verdict.js';
import { json, parseBody } from './http.js';

const ERROR_STATUS = {
  'unknown-backup': 404,
  conflict: 409,
  'invalid-file': 409,
  schema: 422,
};

/**
 * @param {import('node:http').ServerResponse} res
 * @param {Error & {code?: string, details?: Record<string, any>}} error
 */
function fail(res, error) {
  json(res, {
    error: error.message,
    code: error.code ?? null,
    currentRevision: error.details?.currentRevision ?? null,
  }, ERROR_STATUS[error.code] ?? 400);
}

/**
 * Settings history: versioned backups of agent-portal.json, a redacted change history, and a rollback that
 * needs a preview first (its token binds the confirmation to the revision the preview saw).
 */
export function createConfigHistoryRoutes() {
  return {
    'GET /api/settings/config-history': (_req, res) => {
      try {
        let listing = configBackups();
        json(res, {
          ...listing,
          ...describeVersions(listing),
        });
      } catch (error) {
        fail(res, error);
      }
    },

    'POST /api/settings/config-history/preview': async (req, res) => {
      try {
        let { backupId } = await parseBody(req);
        let preview = previewConfigRollback(String(backupId ?? ''));
        let selected = describeVersions(configBackups()).versions.find(version => version.id === preview.backupId) ?? null;
        json(res, {
          ...preview,
          selected,
          consequences: restoreConsequences(preview.changes),
        });
      } catch (error) {
        fail(res, error);
      }
    },

    'POST /api/settings/config-history/rollback': async (req, res) => {
      try {
        let { backupId, confirmToken } = await parseBody(req);
        let result = confirmConfigRollback(String(backupId ?? ''), String(confirmToken ?? ''));
        markVerdict(res, result);
        json(res, { ok: true, ...result });
      } catch (error) {
        fail(res, error);
      }
    },
  };
}
