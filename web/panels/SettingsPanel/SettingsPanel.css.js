export default`
:host,
pg-settings-panel {
  display: block;
  height: 100%;
}

pg-settings-panel {
  .stg-shell {
    height: 100%;
    --sn-list-detail-border: transparent;
    --sn-list-detail-radius: 0;

    /* The search takes the list header; the empty sidebar heading would share its width. */
    .sn-list-detail-sidebar .sn-list-detail-heading {
      display: none;
    }
  }

  .stg-search {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--sn-step-4);
    --sn-field-margin-block-end: 0;

    input {
      flex: 1;
    }
  }

  .stg-detail,
  .stg-section {
    display: flex;
    flex-direction: column;
    gap: var(--sn-step-6);
    --sn-card-margin-block-end: 0;
  }

  .stg-section,
  .stg-section > *,
  .stg-detail > * {
    &[hidden] {
      display: none;
    }
  }

  .stg-shell:not([searching]) .stg-section > sn-section-header {
    display: none;
  }

  .stg-detail > .stg-status {
    margin: 0;

    &:empty {
      display: none;
    }
  }

  .stg-nav-items,
  .stg-itemize-contents,
  .stg-instance-items {
    display: contents;

    &[hidden] {
      display: none;
    }
  }

  .stg-metrics-list[hidden],
  .stg-directory-items[hidden] {
    display: none;
  }

  pg-settings-nav-item,
  pg-settings-metric,
  pg-settings-instance-card,
  pg-network-approval-item,
  pg-provider-auth-banner,
  pg-model-directory-row {
    display: block;
  }

  pg-provider-tab-item,
  pg-model-suggestion-item,
  pg-model-chip-item {
    display: inline-flex;
    flex: 0 0 auto;
  }

  pg-settings-metric:not(:last-child) sn-metric {
    border-block-end: 1px solid var(--sn-sys-outline-subtle);
  }
}

.stg-actions {
  display: flex;
  gap: 8px;
  margin-bottom: 16px;
}

.stg-status {
  margin-bottom: 16px;
  font-size: 11px;
  color: var(--sn-sys-on-surface-dim);
}

.stg-status[data-status="warning"],
.pg-language-status[data-status="warning"],
.pg-network-status[data-status="warning"],
.pm-auth-banner[data-status="warning"],
.pm-auth-card[data-status="warning"],
.pm-status[data-status="warning"] {
  color: var(--sn-sys-warning);
}

.stg-status[data-status="success"],
.pg-language-status[data-status="success"],
.pg-network-status[data-status="success"],
.pm-auth-banner[data-status="success"],
.pm-auth-card[data-status="success"],
.pm-status[data-status="success"] {
  color: var(--sn-sys-success);
}

.stg-status[data-status="error"],
.pg-language-status[data-status="error"],
.pg-network-status[data-status="error"],
.pm-auth-banner[data-status="error"],
.pm-auth-card[data-status="error"],
.pm-status[data-status="error"] {
  color: var(--sn-sys-danger);
}

.pm-status[data-status="accent"] {
  color: var(--sn-sys-accent);
}

.stg-empty-error {
  --sn-empty-state-color: var(--sn-sys-danger);
}

.stg-spin {
  animation: spin 1s linear infinite;
  animation-play-state: var(--sn-animation-play-state);
  font-size: 14px;
}

.stg-integrations {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.stg-instance-section {
  margin-block-end: 16px;
}

.stg-search-icon {
  font-size: 16px;
  color: var(--sn-sys-on-surface-dim);
}

.pg-stg-pulse {
  animation: pg-stg-pulse 1.5s ease infinite;
  animation-play-state: var(--sn-animation-play-state);
}

@keyframes pg-stg-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}

.pg-library-settings,
.pg-language-settings,
.pg-theme-gallery-settings,
.pg-voice-settings,
.pg-network-settings {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.pg-language-settings select,
.pg-voice-grid input {
  font-family: var(--sn-font);
}

.pg-voice-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(140px, 1fr));
  gap: 10px;
}

.pg-voice-settings sn-section-header {
  margin-block-start: var(--sn-step-1);
}

@media (max-width: 760px) {
  .pg-voice-grid {
    grid-template-columns: 1fr;
  }
}

.pg-library-settings input {
  font-family: var(--sn-font-mono);
}

.pg-language-note,
.pg-language-status,
.pg-theme-gallery-settings-note,
.pg-voice-note,
.pg-library-note {
  font-size: 11px;
  line-height: 1.4;
  color: var(--sn-sys-on-surface);
}

.pg-theme-gallery-settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--sn-step-5);
}

.pg-theme-gallery-settings-look {
  font-size: var(--sn-text-sm);
  color: var(--sn-sys-on-surface);
}

.pg-settings-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--sn-sys-on-surface);
}

.pg-settings-toggle input {
  margin: 0;
}

.pg-network-status {
  min-height: 16px;
  font-size: 11px;
  color: var(--sn-sys-on-surface-dim);
}

.pg-network-links {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pg-network-approvals {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pg-network-request {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 8px;
  align-items: center;
  padding: 8px;
  border: 1px solid var(--sn-sys-outline);
  border-radius: var(--sn-radius-sm);
  background: var(--sn-sys-surface-raised);
}

.pg-network-request-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.pg-network-request-title {
  color: var(--sn-sys-on-surface);
  font-size: 12px;
  font-weight: 600;
}

.pg-network-request-meta {
  color: var(--sn-sys-on-surface-dim);
  font: 11px var(--sn-font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pg-network-request-actions {
  display: flex;
  gap: 6px;
}

.pg-network-links a {
  color: var(--sn-sys-accent);
  font: 11px var(--sn-font-mono);
  text-decoration: none;
}

.pg-network-links a:hover {
  text-decoration: underline;
}

.pm-model-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.pm-model-suggestions[hidden],
.pm-auth-card[hidden],
.pm-directory[hidden],
.pm-tags[hidden] {
  display: none;
}

.pm-model-suggestions span {
  color: var(--sn-sys-on-surface-dim);
  font-size: 11px;
}

.pm-suggest-model {
  font: 11px var(--sn-font-mono);
}

/* Provider Models Section */
.pm-provider-tabs {
  display: flex;
  gap: 4px;
  margin-bottom: 12px;
}

.pm-provider-tab {
  flex: 0 0 auto;
}

.pm-auth-status {
  margin-bottom: 10px;
}

.pm-auth-summary {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 16px;
}

.pm-auth-summary[hidden] {
  display: none;
}

.pm-auth-banner,
.pm-auth-card {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--sn-sys-outline);
  border-radius: 8px;
  background: var(--sn-sys-surface);
  color: var(--sn-sys-on-surface-dim);
}

.pm-auth-banner {
  background: var(--sn-sys-surface-raised);
}

.pm-auth-banner .material-symbols-outlined,
.pm-auth-card .material-symbols-outlined {
  font-size: 18px;
}

.pm-auth-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 260px;
  min-width: 0;
}

.pm-auth-copy strong {
  color: var(--sn-sys-on-surface);
  font-size: 12px;
  font-weight: 700;
}

.pm-auth-copy span {
  font-size: 11px;
  overflow-wrap: anywhere;
}

.pm-auth-action {
  margin-left: auto;
}

.pm-model-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 12px;
  min-height: 40px;
  padding: 8px;
  border: 1px solid var(--sn-sys-outline);
  border-radius: 8px;
  background: var(--sn-sys-surface);
}

.pm-model-chip {
  font-family: var(--sn-font-mono);
  cursor: default;
}

.pm-model-chip .remove {
  cursor: pointer;
  color: var(--sn-sys-on-surface-dim);
  font-size: 13px;
  line-height: 1;
  border-radius: 50%;
  width: 14px;
  height: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.pm-model-chip .remove:hover {
  color: var(--sn-sys-danger);
  background: color-mix(in oklch, var(--sn-sys-danger) var(--sn-sys-state-hover-mix), var(--sn-sys-surface));
}

/* Directory & Grid */
.pm-directory {
  border: 1px solid var(--sn-sys-outline);
  border-radius: 8px;
  background: var(--sn-sys-surface);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  margin-top: 12px;
}

.pm-search {
  padding: 8px 12px;
  border-bottom: 1px solid var(--sn-sys-outline);
  background: var(--sn-sys-surface-raised);
  display: flex;
  gap: 8px;
  align-items: center;
}

.pm-search input {
  flex: 1;
  background: transparent;
  border: none;
  color: var(--sn-sys-on-surface);
  font-size: 13px;
  outline: none;
}

.pm-grid-header {
  display: grid;
  grid-template-columns: 40px minmax(200px, 2fr) minmax(70px, 1fr) minmax(80px, 1fr) 90px 90px;
  padding: 8px 12px;
  background: var(--sn-sys-surface-toolbar);
  border-bottom: 1px solid var(--sn-sys-outline);
  font-size: var(--sn-header-section-title-size);
  font-weight: var(--sn-header-section-title-weight);
  text-transform: var(--sn-header-section-title-transform);
  color: var(--sn-header-section-title-color);
  align-items: center;
}

.pm-grid-header .sortable {
  cursor: pointer;
  user-select: none;
  display: flex;
  align-items: center;
  gap: 4px;
}

.pm-grid-header .sortable:hover {
  color: var(--sn-sys-on-surface);
}

.pm-grid-header .sortable.active {
  color: var(--sn-sys-accent);
}

.pm-grid-body {
  max-height: 350px;
  overflow-y: auto;
}

.pm-grid-row {
  display: grid;
  grid-template-columns: 40px minmax(200px, 2fr) minmax(70px, 1fr) minmax(80px, 1fr) 90px 90px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--sn-sys-outline-subtle);
  align-items: center;
  transition: background 0.1s;
}

.pm-grid-row:hover {
  background: color-mix(in oklch, var(--sn-sys-accent) var(--sn-sys-state-hover-mix), var(--sn-sys-surface));
}

pg-model-directory-row:last-child .pm-grid-row {
  border-bottom: none;
}

.pm-col-star {
  cursor: pointer;
  color: var(--sn-sys-on-surface-dim);
  font-size: 16px;
  user-select: none;
}

.pm-col-star:hover {
  color: var(--sn-sys-on-surface);
}

.pm-col-star.active {
  color: var(--sn-sys-warning);
}

.pm-col-name {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow: hidden;
}

.pm-model-name {
  font-weight: 500;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-model-id {
  font-family: var(--sn-font-mono);
  font-size: 10px;
  color: var(--sn-sys-on-surface-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.pm-tags {
  display: flex;
  gap: 4px;
  margin-top: 2px;
}

.pm-tag {
  font-size: 9px;
}

.pm-tag .material-symbols-outlined {
  font-size: 12px;
}

.pm-col-ctx {
  font-family: var(--sn-font-mono);
  font-size: 11px;
  color: var(--sn-sys-on-surface-dim);
}

.pm-col-price {
  font-family: var(--sn-font-mono);
  font-size: 11px;
  color: var(--sn-sys-success);
}

.pm-price-free {
  color: var(--sn-sys-accent);
  font-weight: 600;
  font-size: 10px;
  text-transform: uppercase;
}

.pm-actions {
  display: flex;
  gap: 8px;
  align-items: center;
}

.pm-status {
  font-size: 11px;
  color: var(--sn-sys-on-surface-dim);
  margin-left: 8px;
}

.pm-model-empty {
  padding: 4px;
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
`;
