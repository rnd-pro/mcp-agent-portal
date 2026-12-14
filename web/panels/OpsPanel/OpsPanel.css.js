export default `
:host {
  display: block;
  height: 100%;
}

pg-ops-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;

  sn-event-feed {
    flex: 1 1 auto;
    min-height: 0;

    /* The feed's own display rule outranks [hidden]; the pane header above replaces this header. */
    .sn-event-feed-header[hidden] {
      display: none;
    }
  }
}
`;
