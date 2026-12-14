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
    padding: var(--sn-step-8);
  }

  .rtc-summary {
    display: grid;
    gap: var(--sn-step-6);
    grid-template-columns: repeat(5, minmax(130px, 1fr));
    margin-bottom: var(--sn-step-8);
  }

  .rtc-summary-card {
    display: block;
    min-height: 86px;
    --sn-card-margin-block-end: 0;
    --sn-metric-border: transparent;
    --sn-metric-gap: var(--sn-step-5);
    --sn-metric-label-size: var(--sn-text-xs);
    --sn-metric-value-size: 24px;
    --sn-metric-value-weight: 700;
  }

  .rtc-summary-note {
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-xs);
    margin-top: var(--sn-step-4);
  }

  .rtc-section-head {
    margin-bottom: var(--sn-step-5);
  }

  .rtc-updated {
    color: var(--sn-sys-on-surface-dim);
    font-size: var(--sn-text-sm);
  }

  .rtc-instance-list {
    display: grid;
    gap: var(--sn-step-5);
  }

  .rtc-instance {
    display: block;
    --sn-card-margin-block-end: 0;
  }

  .rtc-instance-head {
    align-items: center;
    display: flex;
    gap: var(--sn-step-5);
    justify-content: space-between;
    margin-bottom: var(--sn-step-6);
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
    gap: var(--sn-step-4) var(--sn-step-7);
    grid-template-columns: repeat(4, minmax(120px, 1fr));
    --sn-metric-border: transparent;
    --sn-metric-gap: var(--sn-step-2);
    --sn-metric-label-size: var(--sn-text-2xs);
  }

  .rtc-empty {
    min-height: 140px;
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

  .rtc-host {
    border-top: 1px solid var(--sn-sys-outline);
    margin-top: var(--sn-step-10);
    padding-top: var(--sn-step-9);

    & > .rtc-section-head {
      align-items: center;
      display: flex;
      gap: var(--sn-step-6);
      justify-content: space-between;
    }

    .rtc-section-title {
      color: var(--sn-header-section-title-color);
      font-size: var(--sn-header-section-title-size);
      font-weight: var(--sn-header-section-title-weight);
      text-transform: var(--sn-header-section-title-transform);
    }

    & > .rtc-summary-note {
      margin: calc(-1 * var(--sn-step-3)) 0 var(--sn-step-9);
    }

    & > .rtc-section-title {
      margin: var(--sn-step-9) 0 var(--sn-step-2);
    }

    & > .rtc-instance-list {
      margin-top: var(--sn-step-4);
    }

    .rtc-host-empty {
      min-height: 56px;
    }
  }

  @media (max-width: 900px) {
    .rtc-summary,
    .rtc-metrics {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 560px) {
    .rtc-summary,
    .rtc-metrics {
      grid-template-columns: 1fr;
    }
  }
}
`;
