import { Symbiote } from '@symbiotejs/symbiote';
import { portalRoleLabel, tPortal } from '../../common/localization.js';
import { getJson, isAbortError, postJson } from '../../common/http.js';
import { createLatest } from '../../common/request-scope.js';
import { choiceRows } from './capability-draft.js';
import {
  addRole,
  grantColumns,
  grantTableRows,
  invocationColumns,
  invocationTableRows,
  removeRole,
  requestColumns,
  requestTableRows,
  roleGrantOf,
  roleNames,
  setRoleList,
} from './grant-draft.js';
import template from './CapabilityGrants.tpl.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';

export const GRANT_EDIT_EVENT = 'grant-edit';
const REQUESTS_URL = '/api/capabilities/requests';
const INVOCATIONS_URL = '/api/capabilities/invocations?limit=20';
const TEXT_KEYS = [
  'roles',
  'rolesNote',
  'role',
  'addRole',
  'addRolePlaceholder',
  'addRoleAction',
  'removeRole',
  'grantList',
  'decideList',
  'preview',
  'previewNote',
  'requests',
  'requestsNote',
  'pending',
  'decidedBy',
  'note',
  'approve',
  'reject',
  'trace',
  'refresh',
];

/**
 * @param {string} operation
 * @returns {import('../../common/request-scope.js').RequestScope}
 */
function grantScope(operation) {
  return {
    project: 'global',
    tab: 'resource-groups',
    panel: 'capability-grants',
    operation,
  };
}

// The grants section of the workflow capabilities card: the explicit role grants of the draft (what each role is
// granted and whose requests it may decide), the preview of what every role would be granted at the selected
// layer (source, reason, selected resource and isolation), the approval and reassignment requests agents
// proposed with the human decision, and the latest invocation records as the trace. The card owns the draft;
// an edit here is reported with GRANT_EDIT_EVENT so the card marks it unsaved and refreshes the preview.
export class CapabilityGrants extends Symbiote {
  init$ = {
    ...Object.fromEntries(TEXT_KEYS.map(key => [`${key}Text`, tPortal(`grants.${key}`)])),
    hasRole: false,
    hasPending: false,
    deciding: false,
    statusText: '',
    statusKind: 'muted',
    grantRows: [],
    decideRows: [],
    onRoleToggle: event => this.onRoleToggle(event.target),
  };

  _draft = {};
  _capabilities = [];
  _role = '';
  _loads = createLatest();
  _decisions = createLatest();

  renderCallback() {
    this.ref.grantTable.setColumns(grantColumns(tPortal));
    this.ref.requestTable.setColumns(requestColumns(tPortal));
    this.ref.traceTable.setColumns(invocationColumns(tPortal));
    this.loadActivity();
  }

  destroyCallback() {
    this._loads.dispose();
    this._decisions.dispose();
  }

  /**
   * @param {{draft: Record<string, any>, capabilities: string[]}} data
   */
  setDraft({ draft, capabilities }) {
    this._draft = draft;
    this._capabilities = capabilities;
    this.renderRoles();
  }

  /**
   * @param {Array<object>} grants the preview's grants
   */
  setPreview(grants) {
    this.ref.grantTable.setData({
      rows: grantTableRows(grants ?? [], tPortal),
      emptyText: tPortal('grants.noGrants'),
    });
  }

  renderRoles() {
    let roles = roleNames(this._draft);
    if (!roles.includes(this._role)) this._role = roles[0] ?? '';
    this.ref.role.replaceChildren(...roles.map((role) => {
      let option = document.createElement('option');
      option.value = role;
      option.textContent = portalRoleLabel(role);
      return option;
    }));
    this.ref.role.value = this._role;
    let grants = roleGrantOf(this._draft, this._role);
    this.set$({
      hasRole: Boolean(this._role),
      grantRows: choiceRows('grant', this._capabilities, grants.grant),
      decideRows: choiceRows('decide', this._capabilities, grants.decide),
    });
  }

  edited() {
    this.dispatchEvent(new CustomEvent(GRANT_EDIT_EVENT, {
      bubbles: true,
    }));
  }

  onRoleChange() {
    this._role = this.ref.role.value;
    this.renderRoles();
  }

  onAddRole() {
    let role = addRole(this._draft, this.ref.roleName.value);
    if (!role) {
      this.setStatus(tPortal('grants.addRoleInvalid'), 'error');
      return;
    }
    this.ref.roleName.value = '';
    this._role = role;
    this.renderRoles();
    this.edited();
  }

  onRemoveRole() {
    removeRole(this._draft, this._role);
    this._role = '';
    this.renderRoles();
    this.edited();
  }

  onRoleToggle(input) {
    let field = input.dataset.field;
    let selected = new Set(roleGrantOf(this._draft, this._role)[field]);
    if (input.checked) selected.add(input.value);
    else selected.delete(input.value);
    setRoleList(this._draft, this._role, field, this._capabilities.filter(name => selected.has(name)));
    this.edited();
  }

  setStatus(text, kind) {
    this.set$({
      statusText: text,
      statusKind: kind,
    });
  }

  async loadActivity() {
    let ticket = this._loads.begin(grantScope('load'));
    try {
      let [requests, invocations] = await Promise.all([
        getJson(REQUESTS_URL, { signal: ticket.signal }),
        getJson(INVOCATIONS_URL, { signal: ticket.signal }),
      ]);
      if (!ticket.isCurrent()) return;
      this.showRequests(requests.requests ?? []);
      this.ref.traceTable.setData({
        rows: invocationTableRows(invocations.records ?? [], tPortal),
        emptyText: tPortal('grants.noInvocations'),
      });
    } catch (error) {
      if (isAbortError(error) || !ticket.isCurrent()) return;
      this.setStatus(tPortal('grants.loadFailed', { message: error.message }), 'error');
    }
  }

  showRequests(requests) {
    this.ref.requestTable.setData({
      rows: requestTableRows(requests, tPortal),
      emptyText: tPortal('grants.noRequests'),
    });
    let pending = requests.filter(request => request.state === 'pending');
    this.ref.pending.replaceChildren(...pending.map((request) => {
      let option = document.createElement('option');
      option.value = request.id;
      option.textContent = tPortal('grants.pendingOption', {
        capability: request.capability,
        task: request.taskId,
        role: request.role ?? '-',
      });
      return option;
    }));
    this.$.hasPending = pending.length > 0;
  }

  onDecide(event) {
    let decision = event.currentTarget.dataset.decision;
    let id = this.ref.pending.value;
    if (!id) return null;
    return this._decisions.run(grantScope('decide'), async () => {
      this.$.deciding = true;
      try {
        await postJson(`${REQUESTS_URL}/decide`, {
          id,
          decision,
          decidedBy: this.ref.decidedBy.value,
          note: this.ref.note.value,
        });
        this.ref.note.value = '';
        this.setStatus(tPortal(decision === 'approve' ? 'grants.approved' : 'grants.rejected'), 'success');
      } catch (error) {
        this.setStatus(tPortal('grants.notDecided', { message: error.message }), 'error');
      } finally {
        this.$.deciding = false;
        this.loadActivity();
      }
    });
  }

  onRefresh() {
    this.setStatus('', 'muted');
    this.loadActivity();
  }
}

CapabilityGrants.template = template;

CapabilityGrants.rootStyles = `
pg-capability-grants {
  display: block;
}
`;

CapabilityGrants.reg('pg-capability-grants');

export default CapabilityGrants;
