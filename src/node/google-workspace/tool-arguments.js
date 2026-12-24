// Which arguments of a Google tool name a file. The scope check (agent-scope.js) judges the ids it finds here, so for a
// working role an argument that may name another file refuses the call: Google also accepts spellings that a tool's
// schema does not list (`file_id` for `fileId`).
const FILE_ARGUMENTS = [
  'documentId',
  'spreadsheetId',
  'fileId',
  'folderId',
  'parentId',
];
// Arguments of the official tools that look like a file's name or address and are none.
const OTHER_ARGUMENTS = new Set([
  'chatSpaceId',
  'commentId',
  'folderColorRgb',
  'permissionId',
  'pregeneratedId',
  'revisionId',
  'sheetId',
]);
const MAY_NAME_A_FILE = /file|folder|document|spreadsheet|presentation|drive|parent|ancestor|shortcut|ids?$|ur[il]s?$|links?$/i;

/**
 * File ids a tool call names.
 * @param {Record<string, any>} args
 * @returns {string[]}
 */
export function fileIdsOf(args = {}) {
  return FILE_ARGUMENTS.map(name => args?.[name]).filter(id => typeof id === 'string' && id);
}

/**
 * Why the arguments of a call cannot be judged by the files they name, or null.
 * @param {Record<string, any>} args
 * @param {{type?: string, properties?: Record<string, any>}|null|undefined} schema the tool's own input schema
 * @returns {{reason: string, message: string}|null}
 */
export function argumentRefusal(args, schema) {
  if (!schema || typeof schema !== 'object') {
    return {
      reason: 'schema_unknown',
      message: 'the tool does not say which arguments it takes, so the Portal cannot tell which file the call names',
    };
  }
  let known = Object.keys(schema.properties ?? {});
  for (let [name, value] of Object.entries(args ?? {})) {
    if (!known.includes(name)) {
      return {
        reason: 'unknown_argument',
        message: `the tool has no argument ${name}. It takes ${known.join(', ') || 'none'}`,
      };
    }
    let named = FILE_ARGUMENTS.includes(name);
    if (named ? value !== null && value !== undefined && typeof value !== 'string' : MAY_NAME_A_FILE.test(name) && !OTHER_ARGUMENTS.has(name)) {
      return {
        reason: 'unchecked_file_argument',
        message: `the argument ${name} can name a file or drive that the Portal does not check${named ? '; it takes one id' : ''}`,
      };
    }
  }
  return null;
}
