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
<sn-card process-inner-html="false">
  <span slot="title">{{title}}</span>
  <p class="intro">{{intro}}</p>
  <div class="state" ${{'@data-status': 'stateTone'}}>{{stateText}}</div>
  <div class="usage" ${{'@hidden': '!usageText'}}>{{usageText}}</div>
  <div class="hint" ${{'@hidden': '!hintText'}}>
    <span>{{hintText}}</span>
    <a target="_blank" rel="noopener" ${{href: 'setupUrl', '@hidden': '!setupUrl'}}>{{setupLink}}</a>
  </div>

  <section ${{'@hidden': 'hasClient'}}>
    <sn-section-header ${{'@heading': 'importTitle'}}></sn-section-header>
    <label class="file">
      <span>{{importFile}}</span>
      <input type="file" accept=".json,application/json" ${{onchange: 'onClientFile'}}>
    </label>
    <div class="paste">
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label">{{clientIdLabel}}</span>
        <input type="text" autocomplete="off" spellcheck="false" ref="clientIdInput" placeholder="1234-abc.apps.googleusercontent.com">
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label">{{clientSecretLabel}}</span>
        <input type="password" autocomplete="off" ref="clientSecretInput">
      </sn-field>
      <sn-button process-inner-html="false" ${{onclick: 'onClientPaste'}}>{{saveClient}}</sn-button>
    </div>
  </section>

  <section ${{'@hidden': '!hasClient'}}>
    <div class="client">{{clientText}}</div>
    <div class="actions">
      <sn-button process-inner-html="false" variant="primary" ${{onclick: 'onSignIn', '@disabled': 'authorizing'}}>{{signInLabel}}</sn-button>
      <sn-button process-inner-html="false" ${{onclick: 'onSignOut', '@hidden': '!canSignOut'}}>{{signOut}}</sn-button>
      <sn-button process-inner-html="false" variant="danger" ${{onclick: 'onRemoveClient', '@hidden': 'serviceAccount'}}>{{removeClient}}</sn-button>
    </div>
    <a target="_blank" rel="noopener" ${{href: 'authorizeUrl', '@hidden': '!authorizeUrl'}}>{{openSignIn}}</a>
  </section>

  <form ${{onchange: 'onPermissionsChange'}}>
    <sn-section-header ${{'@heading': 'permissionsTitle'}}></sn-section-header>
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

  <section ${{'@hidden': '!approvalsText'}}>
    <sn-section-header ${{'@heading': 'approvalsTitle'}}></sn-section-header>
    <p class="note">{{approvalsText}}</p>
    <p class="note">{{approvalsNote}}</p>
  </section>

  <div class="message" ${{'@data-status': 'messageTone', '@hidden': '!message'}}>{{message}}</div>
</sn-card>
`;
