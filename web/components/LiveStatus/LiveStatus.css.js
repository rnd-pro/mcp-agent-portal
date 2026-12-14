export default `
pg-live-status {
  position: fixed;
  inset-inline-end: var(--sn-space-md);
  inset-block-end: var(--sn-space-md);
  z-index: var(--sn-overlay-z-base);
  max-width: min(420px, calc(100vw - 2 * var(--sn-space-md)));
  pointer-events: none;
  opacity: 0;
  transition: opacity var(--sn-transition-normal) var(--sn-transition-easing);

  &[disconnected] {
    opacity: 1;
  }

  sn-banner {
    --sn-banner-margin-block-end: 0;
  }
}
`;
