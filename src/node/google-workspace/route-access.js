/**
 * The per-route read check of Team Memory documents, without a model: the Docs tools the agents' hub lists
 * (permission and sign-in) and the route's file scope for each document. A run's preparation records the
 * result for each document it used.
 * @param {object} options
 * @param {ReturnType<import('./workspace-service.js').createWorkspaceService>} options.service
 * @param {ReturnType<import('./agent-scope.js').createAgentScope>} options.scope
 * @returns {(route: import('./agent-scope.js').AgentRoute, documents: Array<{ path: string, id: string }>) => Promise<object>}
 */
export function createRouteAccessCheck({ service, scope }) {
  return async (route, documents = []) => {
    let tools = [];
    let toolError = null;
    if (!service.account.status().signedIn) {
      toolError = 'Google Workspace is not signed in.';
    } else {
      try {
        tools = (await service.client('agents', 'docs').listTools())
          .filter(tool => tool.annotations?.readOnlyHint === true)
          .map(tool => tool.name);
      } catch (error) {
        toolError = error.message;
      }
    }
    let readTool = tools[0] ?? null;
    let checked = [];
    for (let document of documents) {
      let refusal = readTool ? await scope.authorize({
        product: 'docs',
        tool: readTool,
        args: {
          documentId: document.id,
        },
        readOnly: true,
      }, route) : null;
      checked.push({
        path: document.path,
        id: document.id,
        read: Boolean(readTool) && !refusal,
        reason: !readTool ? (toolError ?? 'The agents have no Google Docs read tool (permissions.agents.docs).') : refusal?.message ?? null,
      });
    }
    return {
      docsRead: Boolean(readTool),
      tools,
      scope: scope.enabled ? 'enforced' : 'off',
      documents: checked,
    };
  };
}
