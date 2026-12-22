export default /*css*/ `
:host,
pg-runtime-control,
rc-instance-item {
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
}

pg-runtime-control {
  .rtc-main {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: var(--sn-step-6) var(--sn-step-8);

    sn-section-header {
      margin-block-end: var(--sn-step-4);
    }
  }

  /* As many columns as fit; long values wrap inside their card instead of running into the next one. */
  .rtc-summary {
    display: grid;
    gap: var(--sn-step-4);
    grid-template-columns: repeat(auto-fill, minmax(min(168px, 100%), 1fr));
    margin-bottom: var(--sn-step-6);
  }

  rc-summary-card {
    display: block;
    height: 100%;
  }

  .rtc-summary-card {
    display: block;
    height: 100%;
    --sn-card-padding: var(--sn-step-5) var(--sn-step-6);
    --sn-card-margin-block-end: 0;
    --sn-metric-border: transparent;
    --sn-metric-gap: var(--sn-step-2);
    --sn-metric-label-size: var(--sn-text-xs);
    --sn-metric-value-size: var(--sn-text-2xl);
  }

  .rtc-value {
    display: block;
    text-align: start;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .rtc-summary-note {
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
    margin-top: var(--sn-step-2);
  }

  .rtc-updated {
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-sm);
  }

  .rtc-instance-list {
    display: grid;
    gap: var(--sn-step-4);
  }

  .rtc-instance {
    display: block;
    --sn-card-padding: var(--sn-step-5) var(--sn-step-6);
    --sn-card-margin-block-end: 0;
  }

  .rtc-instance-head {
    align-items: center;
    display: flex;
    gap: var(--sn-step-5);
    justify-content: space-between;
    margin-bottom: var(--sn-step-4);

    &:only-child {
      margin-bottom: 0;
    }
  }

  .rtc-instance-name {
    color: var(--sn-sys-on-surface);
    font-size: var(--sn-text-md);
    font-weight: var(--sn-card-title-weight);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .rtc-status {
    align-items: center;
    color: var(--sn-sys-success);
    display: inline-flex;
    flex-shrink: 0;
    font-size: var(--sn-text-sm);
    gap: var(--sn-step-3);
  }

  .rtc-status-dot {
    background: currentColor;
    border-radius: 50%;
    height: 7px;
    width: 7px;
  }

  .rtc-metrics {
    display: grid;
    gap: var(--sn-step-2) var(--sn-step-7);
    grid-template-columns: repeat(auto-fill, minmax(min(144px, 100%), 1fr));
    --sn-metric-border: transparent;
    --sn-metric-gap: var(--sn-step-1);
    --sn-metric-label-size: var(--sn-text-2xs);
  }

  /* An empty list is one line, not a placeholder block. */
  .rtc-empty,
  .rtc-host-empty {
    --sn-empty-state-padding: var(--sn-step-4);
  }

  .rtc-status {
    &[data-variant='waiting'],
    &[data-variant='warning'] {
      color: var(--sn-sys-warning);
    }

    &[data-variant='error'] {
      color: var(--sn-sys-error);
    }
  }

  /* The runtime version and the host are separate sections below the instance list. */
  rc-runtime-activation {
    display: block;

    /* The running build and its health are long values: one half of the card each. */
    .rtc-metrics {
      grid-template-columns: 1fr 1fr;
    }
  }

  .rtc-actions {
    display: flex;
    gap: var(--sn-step-3);
    margin-top: var(--sn-step-4);
  }

  .rtc-host,
  rc-runtime-activation {
    border-top: 1px solid var(--sn-sys-outline);
    margin-top: var(--sn-step-8);
    padding-top: var(--sn-step-6);

    & > .rtc-summary-note {
      margin: calc(-1 * var(--sn-step-2)) 0 var(--sn-step-6);
    }

    & > .rtc-instance + sn-section-header,
    & > .rtc-instance-list + sn-section-header {
      margin-block-start: var(--sn-step-7);
    }
  }
}
`;
