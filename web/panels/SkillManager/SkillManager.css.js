export default `
:host {
  display: block;
}

pg-skill-manager {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;

  & .pg-code-stats {
    color: var(--sn-cat-server);
    font-size: var(--sn-text-xs);
    white-space: nowrap;
  }

  & code-block {
    flex: 1;
    min-height: 0;
    cursor: text;
  }

  & .pg-source-editor {
    display: none;
    flex: 1;
    min-height: 0;
    width: 100%;
  }

  &[mode-edit] code-block {
    display: none;
  }

  &[mode-edit] .pg-source-editor {
    display: block;
  }
}
`;
