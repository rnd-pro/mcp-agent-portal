export default`
<sn-card process-inner-html="false" interactive>
  <div class="project-title">
    <a ref="link" bind="title: projectName">{{projectName}}</a>
    <sn-badge class="token-badge" ref="tokenBadge"></sn-badge>
  </div>
  <div class="path" bind="title: projectPath">{{projectPath}}</div>
</sn-card>
`;
