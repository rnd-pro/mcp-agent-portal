export default `
:host {
  display: block;
}

  pg-code-viewer {
    --sn-code-gutter-bg: var(--sn-sys-surface);
    display: block;
    height: 100%;
    overflow: hidden;

    sn-async-state {
      height: 100%;
    }
  }
  pg-code-viewer source-viewer {
    height: 100%;
  }
`;
