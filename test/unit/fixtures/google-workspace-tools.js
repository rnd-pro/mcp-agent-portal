// The input arguments of Google's official Workspace MCP tools, from the public reference
// (developers.google.com/workspace/<product>/api/reference/mcp, read 2026-12-24). The Portal offers Docs, Drive and Sheets.
const ARGUMENTS = {
  docs: {
    read_doc: ['documentId', 'commentsIncluded'],
    update_doc: ['documentId', 'requests', 'writeControl'],
  },
  drive: {
    add_comment_reply: ['fileId', 'commentId', 'replyContent'],
    copy_file: ['fileId', 'title', 'parentId', 'pregeneratedId'],
    create_file: ['title', 'mimeType', 'contentMimeType', 'content', 'base64Content', 'textContent', 'parentId', 'disableConversionToGoogleType', 'inheritedPermissionsDisabled', 'addAppProperties', 'pregeneratedId'],
    download_file_content: ['fileId', 'exportMimeType', 'revisionId'],
    get_file_metadata: ['fileId', 'excludeContentSnippets', 'snippetVerbosity', 'includeRichMetadata', 'includeExternalityState'],
    get_file_permissions: ['fileId'],
    get_shared_drive_metadata: ['sharedDriveId'],
    list_file_revisions: ['fileId'],
    list_recent_files: ['orderBy', 'pageToken', 'pageSize', 'excludeContentSnippets', 'snippetVerbosity', 'includeExternalityState'],
    list_shared_drives: ['pageSize', 'pageToken', 'query'],
    read_file_content: ['fileId', 'includeComments'],
    request_access: ['fileId', 'role', 'emailMessage'],
    resolve_comment_thread: ['fileId', 'commentId', 'operation'],
    search_files: ['query', 'pageToken', 'pageSize', 'excludeContentSnippets', 'snippetVerbosity', 'orderBy', 'includeRichMetadata', 'includeExternalityState'],
    share_file: ['fileId', 'role', 'emailAddress', 'chatSpaceId', 'permissionId', 'expirationTime'],
    trash_file: ['fileId'],
    update_file: ['fileId', 'upsertAppProperties', 'removeAppProperties', 'title', 'parentId', 'description', 'folderColorRgb', 'inheritedPermissionsDisabled', 'readOnly', 'readOnlyReason', 'writersCanShare', 'downloadRestriction', 'etag', 'starred'],
    upload_file_revision: ['fileId', 'base64Content', 'textContent', 'contentMimeType', 'etag'],
  },
  sheets: {
    append_values: ['spreadsheetId', 'range', 'values'],
    batch_clear_values: ['spreadsheetId', 'ranges'],
    copy_sheet_to_another_spreadsheet: ['spreadsheetId', 'sheetId', 'destinationSpreadsheetId'],
    get_spreadsheet: ['spreadsheetId', 'includeGridData', 'fields', 'commentsIncluded', 'ranges'],
    get_values: ['spreadsheetId', 'range'],
    insert_dimension: ['spreadsheetId', 'sheetId', 'dimension', 'startIndex', 'endIndex', 'inheritFromBefore'],
    update_formulas: ['spreadsheetId', 'range', 'formulas'],
    update_spreadsheet: ['spreadsheetId', 'requests', 'writeControl'],
    update_values: ['spreadsheetId', 'range', 'values'],
  },
};

/** @type {Record<string, Array<{name: string, inputSchema: object, annotations: {readOnlyHint: boolean}}>>} */
export const GOOGLE_TOOLS = Object.fromEntries(Object.entries(ARGUMENTS).map(([product, tools]) => [
  product,
  Object.entries(tools).map(([name, names]) => ({
    name,
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(names.map(argument => [argument, {}])),
    },
    annotations: {
      readOnlyHint: /^(read|get|list|search|download)_/.test(name),
    },
  })),
]));
