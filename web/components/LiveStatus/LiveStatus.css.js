export default `
pg-live-status {
  position: fixed;
  inset-inline-end: var(--sn-space-md);
  inset-block-end: var(--sn-space-md);
  z-index: var(--sn-overlay-z-base);
  display: flex;
  flex-direction: column;
  gap: var(--sn-space-sm);
  max-width: min(420px, calc(100vw - 2 * var(--sn-space-md)));
  pointer-events: none;

  sn-banner {
    --sn-banner-margin-block-end: 0;
  }

  sn-banner[variant="warning"] {
    opacity: 0;
    transition: opacity var(--sn-transition-normal) var(--sn-transition-easing);
  }

  &[disconnected] sn-banner[variant="warning"] {
    opacity: 1;
  }

  sn-banner[variant="error"] {
    pointer-events: auto;
  }
}
`;
