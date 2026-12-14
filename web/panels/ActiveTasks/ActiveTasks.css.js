export default `
:host,
pg-active-tasks {
  display: block;
  height: 100%;

  & .at-shell {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  & sn-section-header select {
    min-block-size: var(--sn-button-min-height);
    padding: var(--sn-step-2) var(--sn-step-4);
    border: 1px solid var(--sn-field-control-border);
    border-radius: var(--sn-field-control-radius);
    background: var(--sn-field-control-bg);
    color: var(--sn-field-control-color);
    font: inherit;
    font-size: var(--sn-field-control-font-size);
  }

  & .at-main {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: var(--sn-space-lg);
  }

  & .at-refreshing {
    opacity: 0.5;
  }
}
`;
