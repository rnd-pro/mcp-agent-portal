export default `
pg-git-changes {
  display: block;
  height: 100%;

  sn-list-detail-shell {
    height: 100%;
    --sn-list-detail-sidebar-width: minmax(240px, 32%);

    .sn-list-detail-main {
      --sn-list-detail-title-transform: none;
    }
  }

  .change-list[hidden],
  sn-source-diff[hidden] {
    display: none;
  }

  .change-list {
    display: grid;
    gap: var(--sn-step-4);

    h4 {
      margin: 0;
      padding: var(--sn-step-2) var(--sn-step-6);
      color: var(--sn-sys-on-surface-dim);
      font-size: var(--sn-text-xs);
      font-weight: 600;
      text-transform: uppercase;
    }

    section[hidden],
    .notice[hidden] {
      display: none;
    }
  }

  .summary,
  .notice {
    display: flex;
    flex-wrap: wrap;
    gap: var(--sn-step-3);
    margin: 0;
    padding: var(--sn-step-2) var(--sn-step-6);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
  }

  .additions {
    color: var(--sn-sys-success);
  }

  .deletions {
    color: var(--sn-sys-danger);
  }

  .change-detail {
    display: grid;
    gap: var(--sn-step-4);
  }

  sn-source-diff {
    .sn-source-diff-info {
      display: none;
    }

    .sn-source-diff-toolbar {
      justify-content: flex-end;
    }

    .sn-source-diff-body {
      max-height: none;
    }
  }
}
`;
