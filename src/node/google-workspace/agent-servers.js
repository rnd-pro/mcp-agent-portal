import { EXPECTED_REVISION_ARGUMENT, isLinkedOnlyRoute, isWorkingRoute } from './agent-scope.js';
import { isFolderListing, LINKED_FOLDER_TOOL } from './linked-folders.js';
import { toolResultValue } from './mcp-client.js';
import { sizeRefusal } from './size-refusals.js';
import { fileIdsOf } from './tool-arguments.js';
import { agentToolName } from './workspace-service.js';

/** `_meta` key under which the hub passes the calling agent's route to an in-process server. */
export const AGENT_ROUTE_META = 'agent-portal/route';

const SEARCH_TOOL = 'search_files';
const LISTING_PAGE = 100;
const FOLDER_LISTING = Object.freeze({
  name: LINKED_FOLDER_TOOL,
  description: 'Lists the files directly inside a Google Drive folder that the owner or the tracker row linked in the task of this run: id, name, type and size. Subfolders and shortcuts are left out. It takes no search text.',
  inputSchema: {
    type: 'object',
    properties: {
      folderId: {
        type: 'string',
        description: 'Id of the linked folder.',
      },
      pageToken: {
        type: 'string',
        description: 'nextPageToken of the page before.',
      },
    },
    required: ['folderId'],
  },
  annotations: {
    readOnlyHint: true,
  },
});

function errorResult(text, reason = null) {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text,
      },
    ],
    ...(reason ? {
      structuredContent: {
        refused: reason,
      },
    } : {}),
  };
}

function withRevisionArgument(tool) {
  let schema = tool.inputSchema ?? {
    type: 'object',
  };
  return {
    ...tool,
    description: `${tool.description ?? ''}\n\nPortal write guard: pass ${EXPECTED_REVISION_ARGUMENT}, the revision of the file you read; a newer revision refuses the write.`.trim(),
    inputSchema: {
      ...schema,
      properties: {
        ...schema.properties,
        [EXPECTED_REVISION_ARGUMENT]: {
          type: 'string',
          description: 'Revision of the file this edit is based on (from the Portal refusal or the file metadata).',
        },
      },
    },
  };
}

// A refusal because of size says who refused, the limit and the way that is open.
function withSizeRefusal(result, args) {
  if (!result?.isError) return result;
  let text = sizeRefusal((result.content ?? []).map(item => item?.text ?? '').join('\n'), {
    fileId: fileIdsOf(args)[0],
  });
  return text ? errorResult(text, 'too_large') : result;
}

/**
 * A listing result without the files the route may not see.
 * @param {object} result
 * @param {ReturnType<import('./agent-scope.js').createAgentScope>} scope
 * @param {object|null} route
 */
async function scopedListing(result, scope, route) {
  let value = toolResultValue(result);
  if (!value || typeof value !== 'object') return result;
  let { value: kept, removed } = await scope.filterListing(value, route);
  if (!removed) return result;
  return {
    ...result,
    ...(result.structuredContent ? {
      structuredContent: kept,
    } : {}),
    content: [
      {
        type: 'text',
        text: JSON.stringify(kept),
      },
      {
        type: 'text',
        text: `[Portal scope] ${removed} file(s) outside this route's scope were left out.`,
      },
    ],
  };
}

/**
 * An in-process MCP server that shows agents one Workspace product through the portal's MCP hub: the official
 * server's tools the agents' permission allows, named `google_<product>_<tool>`, each call forwarded with this
 * installation's Google sign-in. Without a sign-in it lists no tools and a call answers with the reason.
 * With an enabled agent scope (agent-scope.js) every call is checked against the calling route the hub
 * passes in `_meta`, listings are filtered, and authorized writes are revision-guarded and read back. The calls of a
 * working role and of every run held to its linked files are checked with the scope off too.
 * @param {ReturnType<import('./workspace-service.js').createWorkspaceService>} service
 * @param {import('./permissions.js').WorkspaceProduct} product
 * @param {object} [options]
 * @param {ReturnType<import('./agent-scope.js').createAgentScope>|null} [options.scope]
 * @param {(fileId: string) => Promise<string>} [options.readBack] content of a file after a write
 * @returns {{ request: (method: string, params?: object) => Promise<object> }}
 */
export function createAgentServer(service, product, { scope = null, readBack = null } = {}) {
  let client = service.client('agents', product);
  let prefix = agentToolName(product, '');

  // The query comes from the folder id alone, which the scope found among the task's links.
  async function listFolder({ folderId, pageToken }, route) {
    let result = await client.callToolRaw(SEARCH_TOOL, {
      query: `parentId = '${folderId}'`,
      pageSize: LISTING_PAGE,
      excludeContentSnippets: true,
      ...(pageToken ? { pageToken } : {}),
    }).catch((error) => {
      if (error.code !== 'confirmation_required') throw error;
      return errorResult(`${prefix}${LINKED_FOLDER_TOOL}: Google wants a person to confirm this listing, and no saved answer covers it. With a service account the owner allows it in the setting plugins["google-workspace"].approvals: { "drive": { "${SEARCH_TOOL}": "ALLOW_TOOL_ALWAYS" } }, because the Portal lists the folder with that Google tool.`, error.code);
    });
    if (result?.isError) return result;
    let value = toolResultValue(result);
    if (!value || typeof value !== 'object') return errorResult(`Google Drive gave no readable list of folder ${folderId}.`, 'listing_unreadable');
    let listing = {
      folderId,
      ...scope.filesInside(value.files, folderId, route),
      nextPageToken: value.nextPageToken || null,
    };
    return {
      structuredContent: listing,
      content: [
        {
          type: 'text',
          text: JSON.stringify(listing),
        },
      ],
    };
  }

  async function scopedCall(toolName, params) {
    let route = params?._meta?.[AGENT_ROUTE_META] ?? null;
    let args = {
      ...(params.arguments ?? {}),
    };
    let expected = args[EXPECTED_REVISION_ARGUMENT];
    delete args[EXPECTED_REVISION_ARGUMENT];
    let tool = isFolderListing(product, toolName) ? FOLDER_LISTING : (await client.listTools()).find(item => item.name === toolName);
    if (!tool) return client.callToolRaw(toolName, args);
    let readOnly = tool.annotations?.readOnlyHint === true;
    let refusal = await scope.authorize({
      product,
      tool: toolName,
      args,
      readOnly,
    }, route) ?? scope.argumentRefusal({
      product,
      tool: toolName,
      args,
      schema: tool.inputSchema,
    }, route);
    if (refusal) return errorResult(`[Portal scope] ${refusal.message}`, refusal.reason);
    if (tool === FOLDER_LISTING) return listFolder(args, route);
    if (readOnly) return scopedListing(await client.callToolRaw(toolName, args), scope, route);

    let target = fileIdsOf(args)[0] ?? null;
    if (!target || !scope.enabled || !scope.revisionGuard) return client.callToolRaw(toolName, args);
    let stale = await scope.checkRevision(target, expected);
    if (stale) return errorResult(`[Portal write guard] ${stale.message}`, stale.reason);
    let result = await client.callToolRaw(toolName, args);
    if (result?.isError) return result;
    let after = await scope.revisionOf(target).catch(() => null);
    let content = readBack ? await readBack(target).catch(() => null) : null;
    let confirmed = after !== null && String(after) !== String(expected) && (!readBack || typeof content === 'string');
    return {
      ...result,
      content: [
        ...(result.content ?? []),
        {
          type: 'text',
          text: confirmed
            ? `[Portal write guard] ${target}: revision ${expected} -> ${after}; read back ${content === null ? 'by revision' : `${content.length} characters`}.`
            : `[Portal write guard] ${target}: the write is NOT confirmed (revision ${expected} -> ${after ?? 'unreadable'}). Read the file before any further edit.`,
        },
      ],
      structuredContent: {
        ...(result.structuredContent ?? {}),
        writeGuard: {
          fileId: target,
          before: String(expected),
          after: after === null ? null : String(after),
          confirmed,
        },
      },
    };
  }

  /** @type {Record<string, (params: object) => Promise<object>>} */
  let methods = {
    async initialize() {
      return {
        protocolVersion: '2025-06-18',
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: `google-${product}`,
          version: '1',
        },
      };
    },
    async 'tools/list'() {
      if (!service.account.status().signedIn) {
        return {
          tools: [],
        };
      }
      let tools = await client.listTools().catch(() => []);
      if (scope && product === 'drive' && tools.some(tool => tool.name === SEARCH_TOOL)) tools = [...tools, FOLDER_LISTING];
      let guarded = scope?.enabled && scope.revisionGuard;
      return {
        tools: tools.map(tool => ({
          ...(guarded && tool.annotations?.readOnlyHint !== true ? withRevisionArgument(tool) : tool),
          name: agentToolName(product, tool.name),
        })),
      };
    },
    async 'tools/call'(params) {
      let name = String(params?.name ?? '');
      if (!name.startsWith(prefix)) throw new Error(`Unknown tool ${name}.`);
      let toolName = name.slice(prefix.length);
      try {
        let route = params._meta?.[AGENT_ROUTE_META];
        let scoped = scope && (scope.enabled || isFolderListing(product, toolName) || isWorkingRoute(route) || isLinkedOnlyRoute(route));
        let result = scoped ? await scopedCall(toolName, params) : await client.callToolRaw(toolName, params.arguments ?? {});
        return withSizeRefusal(result, params.arguments ?? {});
      } catch (error) {
        let refusal = sizeRefusal(error.message, {
          fileId: fileIdsOf(params.arguments ?? {})[0],
          status: error.status,
        });
        return errorResult(refusal ?? error.message, refusal ? 'too_large' : null);
      }
    },
  };

  return {
    async request(method, params = {}) {
      let handler = methods[method];
      if (!handler) throw new Error(`Method ${method} is not supported.`);
      return handler(params);
    },
  };
}
