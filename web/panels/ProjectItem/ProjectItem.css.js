export default`
:host,
pg-project-item {
  display: block;

  sn-card {
    --sn-card-padding: 10px 12px;
    --sn-card-margin-block-end: 8px;
    transition: border-color 0.2s;
  }

  sn-card:hover {
    border-color: var(--project-accent, var(--sn-sys-accent));
  }

  /* The project name is a section-level title of its card. */
  .project-title {
    display: flex;
    align-items: center;
    gap: var(--sn-step-4);
    min-width: 0;
    margin-bottom: var(--sn-step-1);
    font-size: var(--sn-header-section-title-size);
    font-weight: var(--sn-header-section-title-weight);

    a {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }

  .token-badge {
    --sn-badge-font-size: 10px;
    --sn-badge-font-weight: 500;
    --sn-badge-padding: 1px 6px;
    --sn-badge-radius: 8px;
    --sn-badge-color: var(--sn-cat-server);
    --sn-badge-bg: color-mix(in srgb, var(--sn-cat-server) 10%, transparent);
    --sn-badge-border: color-mix(in srgb, var(--sn-cat-server) 15%, transparent);
    color: var(--sn-cat-server);
    font-family: var(--sn-font-mono);
  }

  .token-badge:empty {
    display: none;
  }

  .path {
    font-size: var(--sn-text-xs);
    font-family: var(--sn-font-mono);
    color: var(--sn-sys-on-surface-dim);
    word-break: break-all;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  a {
    color: var(--project-accent, var(--sn-sys-accent));
    text-decoration: none;
  }

  a:hover {
    text-decoration: underline;
  }
}
`;
