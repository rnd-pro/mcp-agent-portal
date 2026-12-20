import { tPortal } from '../../common/localization.js';

export default `
  <sn-section-header level="pane" process-inner-html="false" bind="@heading: filename">
    <span class="pg-code-stats" role="status" bind="textContent: statusText"></span>
    <sn-button slot="actions" process-inner-html="false" bind="onclick: onToggleEdit; hidden: !canEdit" title="${tPortal('skillEditor.toggleEdit')}">
      <span class="material-symbols-outlined" aria-hidden="true">edit_note</span>
      <span bind="textContent: modeLabel"></span>
    </sn-button>
    <sn-button slot="actions" bind="onclick: onInstall; hidden: !canInstall" title="${tPortal('text.installToTeamLibrary')}">
      <span class="material-symbols-outlined" aria-hidden="true">download</span>
      ${tPortal('text.install')}
    </sn-button>
    <sn-button slot="actions" bind="onclick: onSave; disabled: !dirty; @loading: saving; hidden: !canEdit" title="${tPortal('text.save')}">
      <span class="material-symbols-outlined" aria-hidden="true">save</span>
      ${tPortal('text.save')}
    </sn-button>
  </sn-section-header>
  <code-block ref="preview"></code-block>
  <source-editor class="pg-source-editor" ref="editor" disabled></source-editor>
`;
