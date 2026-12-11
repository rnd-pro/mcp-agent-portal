import { html } from '@symbiotejs/symbiote';

function permissionSelect(consumer, product) {
  return html`
    <select name="${consumer}.${product}">
      <option value="none">{{levelNone}}</option>
      <option value="read">{{levelRead}}</option>
      <option value="write">{{levelWrite}}</option>
    </select>`;
}

export default html`
<sn-card>
  <span slot="title">{{title}}</span>
  <p class="intro">{{intro}}</p>
  <div class="state" ${{'@data-status': 'stateTone'}}>{{stateText}}</div>
  <div class="usage" ${{'@hidden': '!usageText'}}>{{usageText}}</div>
  <div class="hint" ${{'@hidden': '!hintText'}}>
    <span>{{hintText}}</span>
    <a target="_blank" rel="noopener" ${{href: 'setupUrl'}}>{{setupLink}}</a>
  </div>

  <section ${{'@hidden': 'hasClient'}}>
    <h4>{{importTitle}}</h4>
    <label class="file">
      <span>{{importFile}}</span>
      <input type="file" accept=".json,application/json" ${{onchange: 'onClientFile'}}>
    </label>
    <div class="paste">
      <sn-field variant="compact">
        <span slot="label">{{clientIdLabel}}</span>
        <input type="text" autocomplete="off" spellcheck="false" ref="clientIdInput" placeholder="1234-abc.apps.googleusercontent.com">
      </sn-field>
      <sn-field variant="compact">
        <span slot="label">{{clientSecretLabel}}</span>
        <input type="password" autocomplete="off" ref="clientSecretInput">
      </sn-field>
      <sn-button ${{onclick: 'onClientPaste'}}>{{saveClient}}</sn-button>
    </div>
  </section>

  <section ${{'@hidden': '!hasClient'}}>
    <div class="client">{{clientText}}</div>
    <div class="actions">
      <sn-button variant="primary" ${{onclick: 'onSignIn', '@disabled': 'authorizing'}}>{{signInLabel}}</sn-button>
      <sn-button ${{onclick: 'onSignOut', '@hidden': '!signedIn'}}>{{signOut}}</sn-button>
      <sn-button variant="danger" ${{onclick: 'onRemoveClient'}}>{{removeClient}}</sn-button>
    </div>
    <a target="_blank" rel="noopener" ${{href: 'authorizeUrl', '@hidden': '!authorizeUrl'}}>{{openSignIn}}</a>
  </section>

  <form ${{onchange: 'onPermissionsChange'}}>
    <h4>{{permissionsTitle}}</h4>
    <div class="grid">
      <span></span>
      <span>{{queueLabel}}</span>
      <span>{{agentsLabel}}</span>
      <span>{{sheetsLabel}}</span>
      ${permissionSelect('queue', 'sheets')}
      ${permissionSelect('agents', 'sheets')}
      <span>{{docsLabel}}</span>
      ${permissionSelect('queue', 'docs')}
      ${permissionSelect('agents', 'docs')}
      <span>{{driveLabel}}</span>
      ${permissionSelect('queue', 'drive')}
      ${permissionSelect('agents', 'drive')}
    </div>
    <p class="note">{{permissionsNote}}</p>
  </form>

  <div class="message" ${{'@data-status': 'messageTone', '@hidden': '!message'}}>{{message}}</div>
</sn-card>
`;
