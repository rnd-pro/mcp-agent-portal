// The inspector's fact groups and the owner controls it folds away.
export default /*css*/ `
pg-workflow-card-inspector pg-wci-execution-group {
  display: block;

  &:first-child .wci-group-label {
    margin-block-start: 0;
  }
}

pg-workflow-card-inspector pg-wci-execution-row,
pg-workflow-card-inspector pg-wci-control-fact-row {
  display: grid;
  grid-template-columns: subgrid;
  grid-column: 1 / -1;
}

pg-workflow-card-inspector pg-wci-controls,
pg-workflow-card-inspector pg-wci-control-action,
pg-workflow-card-inspector pg-wci-control-descendant {
  display: block;
}

pg-workflow-card-inspector pg-wci-control-action {
  display: inline-flex;
}

pg-workflow-card-inspector .wci-execution-links {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sn-step-2) var(--sn-step-3);
}

pg-workflow-card-inspector pg-wci-execution-link {
  display: inline-flex;
  align-items: center;
  gap: var(--sn-step-2);
}

pg-workflow-card-inspector .wci-facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 6px 10px;
  margin: 0;
  font-size: 11px;

  & dt {
    color: var(--sn-sys-on-surface-dim);
  }

  & dd {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
    white-space: pre-line;
  }

  & dd[data-kind="error"] {
    color: var(--sn-sys-danger);
  }

  & dd[data-kind="warning"] {
    color: var(--sn-sys-warning);
  }

  & .wci-chat-btn {
    --sn-button-sm-padding: var(--sn-step-1) var(--sn-step-4);
  }
}

pg-workflow-card-inspector .wci-group-label {
  margin-block: 10px 6px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--sn-sys-on-surface);

  &:first-child {
    margin-block-start: 0;
  }
}

pg-workflow-card-inspector .wci-link-hint {
  font-size: 10px;
  color: var(--sn-sys-on-surface-dim);
}

pg-workflow-card-inspector .wci-unavailable {
  margin-block-start: 8px;
  font-size: 11px;
  color: var(--sn-sys-on-surface-dim);

  & summary {
    cursor: pointer;
  }

  & .wci-facts {
    margin-block-start: 6px;
  }
}
`;
