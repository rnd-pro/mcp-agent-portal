export default `
:host {
  display: block;
}

  pg-code-viewer {
    --sn-code-gutter-bg: var(--sn-sys-surface);
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;

    sn-async-state {
      flex: 1;
      min-block-size: 0;
    }
  }
  pg-code-viewer source-viewer {
    height: 100%;
  }
`;
