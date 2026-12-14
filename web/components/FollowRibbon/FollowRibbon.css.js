export default `
:host {
  display: block;
}

  follow-ribbon {
    position: fixed;
    bottom: 20px;
    left: 50%;
    transform: translateX(-50%) translateY(20px);
    z-index: 9999;
    pointer-events: none;
    opacity: 0;
    transition: opacity var(--sn-transition-slow) var(--sn-transition-easing), transform var(--sn-transition-slow) var(--sn-transition-easing);
  }

  follow-ribbon[visible] {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }

  .fr-inner {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 20px;
    border-radius: 24px;
    background: var(--sn-bg-overlay);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border: 1px solid var(--sn-cat-server);
    box-shadow: var(--sn-shadow-lg), var(--sn-accent-glow);
    font-family: var(--sn-font-ui);
    font-size: 12px;
    font-weight: 500;
    color: var(--sn-sys-on-surface);
    white-space: nowrap;
    max-width: 500px;
  }

  .fr-icon {
    font-family: 'Material Symbols Outlined';
    font-size: 16px;
    color: var(--sn-cat-server);
  }

  .fr-text {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .fr-dots::after {
    content: '...';
    display: inline-block;
    width: 16px;
    text-align: left;
    color: var(--sn-sys-on-surface-dim);
  }

  /* The hidden ribbon runs no animation; the shown one follows the reduced-motion tokens. */
  follow-ribbon[visible] {
    .fr-icon {
      animation: fr-pulse var(--sn-animation-duration-slower) var(--sn-transition-easing) infinite;
      animation-play-state: var(--sn-animation-play-state);
    }

    .fr-dots::after {
      animation: fr-dots var(--sn-animation-duration-slow) steps(3) infinite;
      animation-play-state: var(--sn-animation-play-state);
    }
  }

  @keyframes fr-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.5; }
  }

  @keyframes fr-dots {
    0% { content: ''; }
    33% { content: '.'; }
    66% { content: '..'; }
    100% { content: '...'; }
  }
`;
