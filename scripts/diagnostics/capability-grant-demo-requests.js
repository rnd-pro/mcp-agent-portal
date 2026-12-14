// Request flows of the capability grant demo (capability-grant-demo.js): an agent without a grant proposes an
// approval and cannot approve it itself, neither through the hub nor over HTTP with its own secret; a role
// without decide authority is refused, the audio lead decides it, and the task can then invoke the capability
// under the approval. A human approval outside the global limits is refused when decided; a reassignment is
// approved by a person and adds nothing to the requesting task.
import { SOUNDSCAPE } from './capability-grant-demo-parts.js';

const HUMAN = 'Demo reviewer';

/**
 * POST /api/capabilities/requests/decide as a local person, or as an agent with its task secret.
 * @param {number} port
 * @param {object} body
 * @param {string|null} [secret]
 */
async function decideOverHttp(port, body, secret = null) {
  let headers = {
    'content-type': 'application/json',
  };
  if (secret) headers['x-agent-portal-task-secret'] = secret;
  let response = await fetch(`http://127.0.0.1:${port}/api/capabilities/requests/decide`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: await response.json(),
  };
}

/**
 * @param {object} input
 * @param {number} input.port
 * @param {Record<string, {taskId: string, agent: {call: Function}, secret: string}>} input.tasks foley,
 *   lead, designer and writer
 * @param {(who: string, tool: string, args: object, client: object) => Promise<any>} input.logged
 * @param {(name: string, ok: unknown, detail?: unknown) => void} input.check
 * @param {object} input.scene soundscape input
 */
export async function requestFlows({ port, tasks, logged, check, scene }) {
  let { foley, lead, designer, writer } = tasks;
  let http = [];
  async function decided(who, body, secret = null) {
    let result = await decideOverHttp(port, body, secret);
    http.push({
      who,
      route: 'POST /api/capabilities/requests/decide',
      body,
      status: result.status,
      code: result.body.code ?? null,
      state: result.body.request?.state ?? null,
    });
    return result;
  }

  let listed = await logged('foley-assistant', 'capability_list', {}, foley.agent);
  let denial = listed.denied?.find(item => item.capability === SOUNDSCAPE);
  check('the foley assistant sees the soundscape as requested and denied, with a reason', listed.requested?.includes(SOUNDSCAPE) && denial?.code === 'not_role_granted', denial);
  let before = await logged('foley-assistant', 'capability_invoke', {
    capability: SOUNDSCAPE,
    input: scene,
  }, foley.agent);
  check('without a grant the foley assistant cannot invoke the soundscape', before.state === 'refused');

  let proposed = await logged('foley-assistant', 'capability_request', {
    capability: SOUNDSCAPE,
    kind: 'approval',
    reason: 'Footstep layer for the clay forest scene.',
  }, foley.agent);
  let id = proposed.request?.id;
  check('the agent proposes an approval request', proposed.ok && proposed.request.state === 'pending');

  let selfHub = await logged('foley-assistant', 'capability_decide', {
    request_id: id,
    decision: 'approve',
  }, foley.agent);
  let selfHttp = await decided('foley-assistant (own secret)', {
    id,
    decision: 'approve',
  }, foley.secret);
  check('self-approval is refused by the hub and by the HTTP route', selfHub.code === 'self_approval' && selfHttp.status === 409 && selfHttp.body.code === 'self_approval');
  let noAuthority = await logged('sound-designer', 'capability_decide', {
    request_id: id,
    decision: 'approve',
  }, designer.agent);
  check('a role without decide authority is refused', noAuthority.code === 'no_decide_authority');
  let approved = await logged('audio-lead', 'capability_decide', {
    request_id: id,
    decision: 'approve',
    note: 'One scene only.',
  }, lead.agent);
  check('the audio lead approves it', approved.ok && approved.request.state === 'approved' && approved.request.decision?.by?.kind === 'agent');

  let after = await logged('foley-assistant', 'capability_invoke', {
    capability: SOUNDSCAPE,
    input: {
      ...scene,
      seed: 13,
    },
    request_id: 'foley-take-1',
  }, foley.agent);
  check('after the approval the foley assistant invokes the soundscape', after.state === 'succeeded');

  let outside = await logged('sound-designer', 'capability_request', {
    capability: 'image.generate',
    kind: 'approval',
    reason: 'A cover still for the scene.',
  }, designer.agent);
  let outsideDecision = await decided(HUMAN, {
    id: outside.request?.id,
    decision: 'approve',
    decidedBy: HUMAN,
  });
  check('a human approval outside the global limits is refused when decided', outsideDecision.status === 409 && outsideDecision.body.code === 'outside_limits');

  let reassignment = await logged('writer', 'capability_request', {
    capability: SOUNDSCAPE,
    kind: 'reassignment',
    to_role: 'sound-designer',
    reason: 'The scene needs a soundscape; the sound designer holds it.',
  }, writer.agent);
  let reassigned = await decided(HUMAN, {
    id: reassignment.request?.id,
    decision: 'approve',
    decidedBy: HUMAN,
  });
  check('a person approves the reassignment to a role that holds the grant', reassigned.status === 200 && reassigned.body.request?.state === 'approved');
  let writerAfter = await logged('writer', 'capability_list', {}, writer.agent);
  check('a reassignment adds nothing to the requesting task', !writerAfter.capabilities.some(item => item.name === SOUNDSCAPE));

  let response = await fetch(`http://127.0.0.1:${port}/api/capabilities/requests`);
  return {
    http,
    requests: (await response.json()).requests,
    foleyInvocation: after.invocation ?? null,
  };
}
