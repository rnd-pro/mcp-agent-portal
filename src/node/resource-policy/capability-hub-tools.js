// Tool schemas of the capability door of the Portal's MCP hub (capability-hub.js).
import { AGENT_RUN_SETTINGS } from '../../../packages/agent-pool-mcp/src/capabilities/grant.js';
import { REQUEST_KINDS } from '../../../packages/agent-pool-mcp/src/capabilities/requests.js';

/** Arguments capability_invoke accepts; anything else is refused as a claimed grant, task or scope. */
export const INVOKE_ARGUMENTS = Object.freeze([
  'capability',
  'input',
  'request_id',
  ...AGENT_RUN_SETTINGS,
]);

export const CAPABILITY_HUB_TOOLS = Object.freeze([
  {
    name: 'capability_list',
    description: 'List what this task asked for, was granted and was denied at intake: for each capability its source (role grant or approval), the selected resource, its isolation, input schema and cost ceiling, or the reason it was denied. Also lists this task\'s approval and reassignment requests.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
    },
  },
  {
    name: 'capability_invoke',
    description: 'Invoke a granted capability. The call waits in the host queue if needed, runs on a resource the grant allows and returns artifact references (art:sha256:...) with their local paths. The project, workflow step and grant come from the task, not from arguments.',
    inputSchema: {
      type: 'object',
      required: [
        'capability',
        'input',
      ],
      properties: {
        capability: {
          type: 'string',
          description: 'A capability from capability_list.',
        },
        input: {
          type: 'object',
          description: 'Input matching the capability\'s schema.',
        },
        request_id: {
          type: 'string',
          description: 'Idempotency id: a repeat returns the first result instead of running again.',
        },
        resource: {
          type: 'string',
          description: 'One of the resources the grant allows for this capability (optional).',
        },
        quality: {
          type: 'string',
          enum: [
            'draft',
            'standard',
            'high',
          ],
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'capability_request',
    description: 'Propose a request for a capability this task was not granted: `approval` asks to use it in this task, `reassignment` asks that the work go to a role that holds it. A human or a higher-authority role decides; this task can never decide its own request.',
    inputSchema: {
      type: 'object',
      required: [
        'capability',
        'kind',
        'reason',
      ],
      properties: {
        capability: {
          type: 'string',
        },
        kind: {
          type: 'string',
          enum: [
            ...REQUEST_KINDS,
          ],
        },
        reason: {
          type: 'string',
          description: 'Why the task needs it (shown to the person who decides).',
        },
        to_role: {
          type: 'string',
          description: 'For a reassignment: the role that should take the work.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'capability_decide',
    description: 'Decide another task\'s capability request, when this task\'s role may decide requests for that capability. A task never decides its own request or one of the task that delegated it.',
    inputSchema: {
      type: 'object',
      required: [
        'request_id',
        'decision',
      ],
      properties: {
        request_id: {
          type: 'string',
        },
        decision: {
          type: 'string',
          enum: [
            'approve',
            'reject',
          ],
        },
        note: {
          type: 'string',
        },
      },
      additionalProperties: false,
    },
  },
]);
