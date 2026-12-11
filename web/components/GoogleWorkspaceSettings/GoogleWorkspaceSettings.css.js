export default `
pg-google-workspace-settings {
  display: block;

  .intro,
  .note,
  .usage,
  .hint,
  .client {
    margin: 0 0 8px;
    font-size: 12px;
    color: var(--sn-sys-on-surface-dim);
  }

  .state {
    margin-bottom: 8px;
    font-weight: 600;

    &[data-status="success"] {
      color: var(--sn-sys-success);
    }

    &[data-status="warning"] {
      color: var(--sn-sys-warning);
    }
  }

  .hint a {
    margin-left: 4px;
    color: var(--sn-sys-accent);
  }

  h4 {
    margin: 16px 0 8px;
    font-size: 12px;
    font-weight: 600;
  }

  .file {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 8px;
    font-size: 12px;
  }

  .paste,
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 8px;
  }

  .grid {
    display: grid;
    grid-template-columns: max-content 1fr 1fr;
    align-items: center;
    gap: 6px 12px;
    font-size: 12px;
  }

  .message {
    margin-top: 8px;
    font-size: 12px;

    &[data-status="error"] {
      color: var(--sn-sys-danger);
    }

    &[data-status="success"] {
      color: var(--sn-sys-success);
    }
  }
}
`;
