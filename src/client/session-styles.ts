/**
 * Token-only native-surface stylesheets for the Scheme B ACP Sessions main
 * panel and left sidebar footer section.
 *
 * All colors, radii, elevations, and layout variables follow DeepSeek Harness
 * theme tokens (`--dsw-alias-*`, `--dsw-specific-*`, `--dsh-*`) so light/dark
 * themes, font-size preferences, and macOS titlebar clearance work seamlessly.
 *
 * @module @miorin/dsh-acp-agents/client/session-styles
 */

export const SESSION_STYLES = `
/* --- Main Panel Shell (mirrors ConversationRoot + ChatView + InputBar) --- */
.acp-main {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family, inherit);
}

.acp-main-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  box-sizing: border-box;
  min-height: 52px;
  padding: 10px 20px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l3);
  padding-inline-start: max(20px, var(--dsh-frame-leading-clearance, 0px));
}

[data-platform='darwin'] .acp-main-header {
  -webkit-app-region: drag;
}

[data-platform='darwin'] .acp-main-header button,
[data-platform='darwin'] .acp-main-header input,
[data-platform='darwin'] .acp-main-header [role='button'],
[data-platform='darwin'] .acp-main-header a {
  -webkit-app-region: no-drag;
}

.acp-main-header-cluster {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.acp-main-title {
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  min-width: 0;
}

.acp-main-cwd {
  max-width: 240px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}

.acp-main-usage {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.acp-main-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.acp-main-body {
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  position: relative;
}

/* --- Collapsible Inner Session Drawer --- */
.acp-drawer {
  width: 248px;
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
}

.acp-drawer-top {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 10px 8px;
  flex: none;
}

.acp-drawer-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.acp-drawer-row {
  display: flex;
  align-items: center;
  gap: 0;
  width: 100%;
  min-width: 0;
  min-height: 36px;
  padding: 5px 8px;
  border: 0;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 18px;
  text-align: start;
  cursor: pointer;
}

.acp-drawer-row[data-active='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
}

.acp-drawer-row:focus-visible {
  outline: var(--dsw-focus-ring-width, 1px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}

@media (hover: hover) {
  .acp-drawer-row:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-drawer-slot {
  inline-size: 16px;
  block-size: 20px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-inline-end: var(--dsh-sidebar-label-gap, 6px);
}

.acp-drawer-row-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.acp-drawer-row-title {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.acp-drawer-row-meta {
  font-size: 11px;
  line-height: 14px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.acp-drawer-empty {
  padding: 16px 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  text-align: center;
}

@media (max-width: 820px) {
  .acp-drawer {
    position: absolute;
    inset: 0 auto 0 0;
    z-index: 20;
    box-shadow: var(--dsw-elevation-soft);
  }
  .acp-main-cwd {
    display: none;
  }
}

/* --- Stage (Chat or Hero) --- */
.acp-stage {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}

.acp-error-banner {
  margin: 10px auto 0;
  width: min(calc(100% - 32px), var(--dsh-chat-content-width, 760px));
  box-sizing: border-box;
  padding: 8px 12px;
  display: flex;
  gap: 8px;
  align-items: flex-start;
  border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent);
  border-radius: var(--dsw-radius-md, 8px);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  color: var(--dsw-alias-state-error-primary);
  font-size: 13px;
  line-height: 19px;
}

.acp-error-banner .acp-grow {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

/* --- Transcript --- */
.acp-transcript-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.acp-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: clip;
  overscroll-behavior-y: contain;
  padding: 20px calc(var(--dsh-composer-side-clearance, 24px) + 16px) 24px;
}

.acp-column {
  max-width: var(--dsh-chat-content-width, 760px);
  width: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.acp-to-bottom {
  position: absolute;
  right: max(20px, var(--dsh-composer-side-clearance, 24px));
  bottom: 14px;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  box-shadow: var(--dsw-elevation-soft);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

@media (hover: hover) {
  .acp-to-bottom:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.acp-entry {
  min-width: 0;
}

.acp-user {
  align-self: flex-end;
  max-width: 82%;
  padding: 10px 14px !important;
  border-radius: 14px !important;
  background: var(--dsw-specific-bubble, var(--dsw-alias-bg-layer-2)) !important;
  color: var(--dsw-alias-label-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: var(--dsh-content-font-size, 14px);
  line-height: 22px;
}

.acp-assistant {
  min-width: 0;
  overflow-wrap: anywhere;
}

.acp-disclosure-body {
  padding: 6px 0 6px 24px;
  display: grid;
  gap: 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 19px;
  overflow-wrap: anywhere;
}

.acp-disclosure-body pre {
  margin: 0;
  white-space: pre-wrap;
  font-family: var(--dsw-font-family-mono, ui-monospace, monospace);
  font-size: 12px;
  line-height: 18px;
}

.acp-tool-status {
  display: inline-block;
  margin-inline-start: 6px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}

.acp-tool-status[data-status='failed'] {
  color: var(--dsw-alias-state-error-primary);
}

.acp-tool-status[data-status='completed'] {
  color: var(--dsw-alias-state-done-primary, var(--dsw-alias-state-success-primary));
}

.acp-tool-locations {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.acp-tool-location {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12px;
  max-width: 100%;
}

.acp-plan-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 6px;
}

.acp-plan-list li {
  display: flex;
  gap: 8px;
  align-items: baseline;
}

.acp-plan-status {
  flex: none;
  width: 14px;
  color: var(--dsw-alias-label-tertiary);
}

.acp-plan-list li[data-status='completed'] {
  color: var(--dsw-alias-label-tertiary);
  text-decoration: line-through;
}

.acp-permission {
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 12px 14px;
  display: grid;
  gap: 10px;
}

.acp-permission-head {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.acp-permission-title {
  font-size: 13px;
  line-height: 19px;
  overflow-wrap: anywhere;
}

.acp-permission-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.acp-permission-status {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}

.acp-note {
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  font-style: italic;
  padding: 2px 0;
}

.acp-entry-error {
  color: var(--dsw-alias-state-error-primary);
  font-size: 13px;
  line-height: 19px;
  overflow-wrap: anywhere;
}

/* --- Native-Styled Floating Composer Card --- */
.acp-composer-wrap {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 6px var(--dsh-composer-side-clearance, 24px) 14px;
}

.acp-composer-card {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 776px);
  padding: 10px 10px 8px 14px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-panel, 16px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1));
  box-shadow: var(--dsw-elevation-soft);
}

.acp-composer-card:focus-within {
  border-color: var(--dsw-alias-border-selected, var(--dsw-alias-state-business-primary));
}

.acp-composer-card textarea {
  display: block;
  width: 100%;
  min-height: 24px;
  max-height: 180px;
  resize: none;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: var(--dsh-content-font-size, 14px);
  line-height: 22px;
  padding: 2px 0;
  overflow-y: auto;
}

.acp-composer-card textarea::placeholder {
  color: var(--dsw-alias-label-tertiary);
}

.acp-composer-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-wrap: wrap;
}

.acp-composer-row .acp-grow {
  flex: 1;
  min-width: 12px;
}

.acp-chip-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  max-width: 210px;
  padding: 0 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.acp-chip-label {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

@media (hover: hover) {
  .acp-chip-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.acp-send {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-state-business-primary));
  color: var(--dsw-alias-label-on-color, #fff);
  cursor: pointer;
}

.acp-send:disabled {
  opacity: 0.35;
  cursor: default;
}

.acp-send.acp-stop {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  border: 0.5px solid var(--dsw-alias-border-l2);
}

.acp-readonly-banner {
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 776px);
  margin: 0 auto 14px;
  box-sizing: border-box;
  padding: 12px 14px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}

.acp-readonly-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

/* --- Hero New Session Stage (mirrors HeroShell.module.css) --- */
.acp-hero {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px var(--dsh-composer-side-clearance, 24px);
  overflow-y: auto;
}

.acp-hero-stack {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 14px;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 776px);
}

.acp-hero-headline {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  font-size: 26px;
  line-height: 32px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.acp-hero-subtitle {
  text-align: center;
  font-size: 13px;
  color: var(--dsw-alias-label-secondary);
  margin-top: -6px;
}

.acp-hero-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 8px;
}

.acp-hero-cwd-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
}

.acp-hero-cwd-input {
  width: min(320px, 100%);
}

.acp-hero-title-input {
  width: min(220px, 100%);
}

.acp-hero-actions {
  display: flex;
  justify-content: center;
  gap: 8px;
}

.acp-loading-row {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: center;
  padding: 14px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
}

.acp-spinner {
  width: 13px;
  height: 13px;
  border-radius: 50%;
  border: 1.5px solid color-mix(in srgb, currentColor 25%, transparent);
  border-top-color: currentColor;
  animation: acp-spin 0.8s linear infinite;
}

@keyframes acp-spin { to { transform: rotate(360deg); } }

@media (prefers-reduced-motion: reduce) {
  .acp-spinner { animation: none; }
}

.acp-modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.acp-form {
  display: grid;
  gap: 12px;
}

.acp-danger {
  color: var(--dsw-alias-state-error-primary);
}

/* --- Left Sidebar Footer Quick List (sidebar.footer.action) --- */
div:has(> .acp-sidebar-section),
div:has(> [data-slot="sidebar.footer.action"] > .acp-sidebar-section),
div:has(> [data-slot="sidebar.footer.action"] > [data-slot-item] > .acp-sidebar-section) {
  flex-wrap: wrap;
}

.acp-sidebar-section {
  flex: 0 0 100%;
  min-inline-size: 0;
}

.acp-sidebar-header {
  display: flex;
  align-items: center;
  block-size: 36px;
  min-inline-size: 0;
}

.acp-sidebar-header h2 {
  display: flex;
  flex: 0 1 auto;
  min-inline-size: 0;
  max-inline-size: calc(100% - var(--dsh-sidebar-row-padding, 12px) - 27px);
  margin: 0;
  margin-inline-start: calc(var(--dsh-sidebar-row-padding, 12px) - 5px);
  font: inherit;
}

.acp-sidebar-heading {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-inline-size: 0;
  max-inline-size: 100%;
  block-size: 24px;
  margin: 0;
  padding: 0;
  padding-inline-start: 4px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  text-align: start;
  cursor: pointer;
  transition: color 100ms ease;
}

.acp-sidebar-label-group {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-inline-size: 0;
  line-height: 20px;
}

.acp-sidebar-title {
  flex: 0 1 auto;
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-sidebar-count {
  flex: none;
  font-variant-numeric: tabular-nums;
}

.acp-sidebar-count[data-active] {
  color: var(--dsw-alias-state-business-primary);
}

.acp-sidebar-count:empty {
  display: none;
}

.acp-sidebar-arrow {
  display: inline-grid;
  flex: none;
  place-items: center;
  inline-size: 22px;
  block-size: 24px;
  color: var(--dsw-alias-label-caption);
  transition: color 100ms ease;
}

.acp-sidebar-arrow > svg {
  transition: transform 150ms var(--ds-ease-in-out, ease-in-out);
}

.acp-sidebar-heading:dir(rtl) .acp-sidebar-arrow > svg {
  transform: rotate(180deg);
}

.acp-sidebar-heading[aria-expanded='true'] .acp-sidebar-arrow > svg {
  transform: rotate(90deg);
}

@media (hover: hover) {
  .acp-sidebar-heading:not([aria-disabled='true']):hover,
  .acp-sidebar-heading:not([aria-disabled='true']):hover .acp-sidebar-arrow {
    color: var(--dsw-alias-label-secondary);
  }
}

.acp-sidebar-action {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  inline-size: 28px;
  block-size: 28px;
  margin-inline-start: auto;
  margin-inline-end: var(--dsh-sidebar-paint-inset, 3px);
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

@media (hover: hover) {
  .acp-sidebar-action:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-sidebar-heading:focus-visible,
.acp-sidebar-action:focus-visible,
.acp-sidebar-row:focus-visible {
  outline: var(--dsw-focus-ring-width, 1px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}

.acp-sidebar-pane {
  display: grid;
  grid-template-rows: 1fr;
  transition: grid-template-rows 200ms ease-out, opacity 100ms ease-out;
}

.acp-sidebar-pane[inert] {
  grid-template-rows: 0fr;
  opacity: 0;
}

.acp-sidebar-clip {
  min-block-size: 0;
  min-inline-size: 0;
  overflow: clip;
}

@media (prefers-reduced-motion: reduce) {
  .acp-sidebar-pane,
  .acp-sidebar-heading,
  .acp-sidebar-arrow,
  .acp-sidebar-arrow > svg {
    transition: none;
  }
}

.acp-sidebar-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-block-size: var(--acp-sidebar-list-limit, min(13rem, 28dvh));
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.acp-sidebar-section[data-list-clipped] .acp-sidebar-list {
  visibility: hidden;
}

.acp-sidebar-row {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 0;
  inline-size: 100%;
  block-size: 32px;
  min-inline-size: 0;
  padding: 0 8px;
  padding-inline-start: calc(var(--dsh-sidebar-row-padding, 12px) - var(--dsh-sidebar-paint-inset, 3px));
  border: 0;
  border-inline: var(--dsh-sidebar-paint-inset, 3px) solid transparent;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  background-clip: padding-box;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.acp-sidebar-row[data-active='true'] {
  background-color: var(--dsw-alias-interactive-bg-hover);
}

@media (hover: hover) {
  .acp-sidebar-row:hover {
    background-color: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-sidebar-slot {
  inline-size: 16px;
  block-size: 20px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.acp-sidebar-row-title {
  flex: 1;
  min-inline-size: 0;
  margin: 0 6px 0 var(--dsh-sidebar-label-gap, 6px);
  font-size: 14px;
  line-height: 20px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-sidebar-row-badge {
  flex: none;
  max-inline-size: 40%;
  margin-inline-end: -1px;
  font-size: 12px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`
