// Which arguments of a Google tool name a file. The scope check (agent-scope.js) judges the ids it finds here, so an
// argument that may name another file refuses the call: Google also accepts spellings that a tool's schema does not list
// (`file_id` for `fileId`). A working role may use only arguments that are known and checked.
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

function unknownArgument(name, known) {
  return {
    reason: 'unknown_argument',
    message: `the tool has no argument ${name}. It takes ${known.join(', ') || 'none'}`,
  };
}

function uncheckedArgument(name) {
  return {
    reason: 'unchecked_file_argument',
    message: `the argument ${name} can name a file or drive that the Portal does not check${FILE_ARGUMENTS.includes(name) ? '; it takes one id' : ''}`,
  };
}

function isUncheckedId(name, value) {
  return FILE_ARGUMENTS.includes(name) && value !== null && value !== undefined && typeof value !== 'string';
}

function mayNameUncheckedFile(name) {
  return MAY_NAME_A_FILE.test(name) && !FILE_ARGUMENTS.includes(name) && !OTHER_ARGUMENTS.has(name);
}

/**
 * Why a call of a route that is not a working role would pass the denied files by, or null: an argument outside the tool's
 * schema that can name a file, or an id that is no text. Every call the schema allows passes.
 * @param {Record<string, any>} args
 * @param {{type?: string, properties?: Record<string, any>}|null|undefined} schema the tool's own input schema
 * @returns {{reason: string, message: string}|null}
 */
export function hiddenFileRefusal(args, schema) {
  let known = schema?.properties ? Object.keys(schema.properties) : null;
  for (let [name, value] of Object.entries(args ?? {})) {
    if (known && !known.includes(name) && mayNameUncheckedFile(name)) return unknownArgument(name, known);
    if (isUncheckedId(name, value)) return uncheckedArgument(name);
  }
  return null;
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
    if (!known.includes(name)) return unknownArgument(name, known);
    if (isUncheckedId(name, value) || mayNameUncheckedFile(name)) return uncheckedArgument(name);
  }
  return null;
}
