export default `
pg-git-changes {
  display: block;
  height: 100%;

  &[review-mode] > sn-list-detail-shell {
    display: none;
  }

  sn-list-detail-shell {
    height: 100%;
    --sn-list-detail-sidebar-width: minmax(240px, 32%);

    .sn-list-detail-main {
      --sn-list-detail-title-transform: none;
    }
  }

  sn-source-diff[hidden],
  sn-empty-state[hidden] {
    display: none;
  }

  .change-list {
    display: grid;
    gap: var(--sn-step-4);

    .groups {
      display: grid;
      gap: var(--sn-step-6);
    }
  }

  .list-status {
    display: flex;
    align-items: center;
    gap: var(--sn-step-3);
    margin: 0;
    padding: var(--sn-step-2) var(--sn-step-6);
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);

    &[hidden] {
      display: none;
    }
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

    .sn-source-diff-engine {
      .cm-editor,
      .cm-mergeView {
        max-block-size: none;
      }
    }
  }
}
`;
