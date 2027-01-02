/**
 * Token-only native-surface stylesheets for embedded interactive ACP UI inside
 * DSH's native `main.conversation` view and Activity Hub review panels.
 *
 * All colors, radii, elevations, and layout variables follow DeepSeek Harness
 * theme tokens (`--dsw-alias-*`, `--dsw-specific-*`, `--dsh-*`) so light/dark
 * themes and font-size preferences work seamlessly.
 *
 * @module @miorin/dsh-acp-agents/client/session-styles
 */

export const SESSION_STYLES = `
/* --- Embedded Native InputBar Scoping --- */
/* Hide native permission, plan, model, and preset controls while ACP owns the composer card (see ancestor-flag.ts). */
[data-composer-card][data-acp-owned] [data-slot="conversation.input.permission"],
[data-composer-card][data-acp-owned] [data-slot="conversation.input.plan"],
[data-composer-card][data-acp-owned] [data-slot="conversation.input.model"],
[data-composer-card][data-acp-owned] div[class*="modes"],
[data-composer-card][data-acp-owned] [data-slot="conversation.input.left"] > [data-plugin="@deepseek-ai/dsh-client-ui-agent-preset"],
[data-composer-card][data-acp-owned] div[class*="trailing"] button[class*="primary"]:not([data-acp-primary]) {
  display: none !important;
}

/* Hide duplicate native header preset label while the live ACP badge is shown (released sessions show both). */
[data-slot="conversation.session.header.actions"][data-acp-live] [data-plugin="@deepseek-ai/dsh-client-ui-agent-preset"],
[data-slot="conversation.session.header.actions"][data-acp-live] [data-session-preset-label] {
  display: none !important;
}

/* --- Portaled Primary Action Button (mirrors InputBar.module.css .primary) --- */
[data-composer-card] button[data-acp-primary],
.acp-send {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-button-info-fill);
  color: var(--dsw-alias-label-on-color);
  cursor: pointer;
  transition: background-color 100ms ease;
}

@media (hover: hover) {
  [data-composer-card] button[data-acp-primary]:not([data-force-stop]):hover:not(:disabled),
  .acp-send:not([data-force-stop]):hover:not(:disabled) {
    background: var(--dsw-alias-button-info-hover, var(--dsw-alias-button-info-fill));
  }
}

[data-composer-card] button[data-acp-primary]:disabled,
.acp-send:disabled {
  opacity: 0.4;
  cursor: default;
}

[data-composer-card] button[data-acp-primary][data-sending]:disabled,
.acp-send[data-sending]:disabled {
  opacity: 1;
  cursor: progress;
}

[data-composer-card] button[data-acp-primary].acp-stop[data-force-stop],
[data-composer-card] button[data-acp-primary][data-force-stop],
.acp-send.acp-stop[data-force-stop] {
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-on-color);
}

@media (hover: hover) {
  [data-composer-card] button[data-acp-primary].acp-stop[data-force-stop]:hover:not(:disabled),
  [data-composer-card] button[data-acp-primary][data-force-stop]:hover:not(:disabled),
  .acp-send.acp-stop[data-force-stop]:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 88%, black);
    color: var(--dsw-alias-label-on-color);
  }
}

.acp-spin-icon {
  animation: acp-icon-spin 800ms linear infinite;
}

.acp-continue-icon {
  transform: scale(1.5);
}

@keyframes acp-icon-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .acp-spin-icon {
    animation-duration: 2400ms;
  }
}

/* --- Unified Hero Agent Picker (mirrors AgentPresetSeat.module.css & PresetPicker.module.css) --- */
.acp-hero-seat-anchor.acp-hero-seat-anchor {
  display: inline-flex;
  min-width: 54px;
  max-width: 100%;
}

button[data-acp-hero-seat],
.acp-hero-seat {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: min(100%, 240px);
  min-height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}

button[data-acp-hero-seat][aria-expanded='true'],
.acp-hero-seat[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
}

@media (hover: hover) {
  button[data-acp-hero-seat]:not(:disabled):hover,
  .acp-hero-seat:not(:disabled):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

button[data-acp-hero-seat]:disabled,
.acp-hero-seat:disabled {
  cursor: default;
  color: var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary));
}

.acp-hero-seat-icon {
  flex: none;
  color: var(--dsw-alias-label-primary);
}

.acp-hero-seat-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-hero-seat-chevron {
  flex: none;
  color: var(--dsw-alias-label-caption);
}

/* Doubled class outranks DSH Menu card defaults on body-portaled menus. */
.acp-hero-menu.acp-hero-menu {
  width: min(320px, calc(100vw - 24px));
}

[data-acp-hero-menu] {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  min-height: 0;
  /* Leave room below the centered Hero so a longer tab does not flip the menu. */
  max-height: min(420px, 45dvh);
}

[data-acp-hero-menu] [role='tablist'] {
  flex: none;
}

[data-acp-hero-menu] [role='tab'] {
  min-width: 0;
  padding-inline: 4px;
  white-space: normal;
  line-height: 16px;
}

[data-acp-hero-menu] > :is([role='tabpanel'], [role='group']) {
  overflow-y: auto;
  overscroll-behavior: contain;
}

.acp-hero-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  text-align: left;
}

.acp-hero-menu-item-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  max-width: 280px;
}

.acp-hero-menu-item-name {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-hero-menu-item-desc {
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
  white-space: normal;
  overflow-wrap: anywhere;
}

.acp-hero-menu-check {
  flex: none;
  margin-left: auto;
  color: var(--dsw-alias-label-primary);
}

.acp-hero-stage-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

@media (hover: hover) {
  .acp-hero-stage-btn:not(:disabled):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-hero-stage-btn:disabled {
  cursor: default;
  opacity: 0.5;
}

/* --- Docked Approval Card (mirrors ApprovalPanel.module.css) --- */
.acp-approval-dock {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 4px calc(var(--dsh-composer-side-clearance, 16px) + 16px) 4px;
}

.acp-approval-card {
  box-sizing: border-box;
  overflow: hidden;
  width: 100%;
  max-width: var(--dsh-chat-content-width, 760px);
  border: 1px solid var(--dsw-alias-state-warn-secondary);
  border-radius: var(--dsw-radius-xl, 16px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1));
  box-shadow: var(--dsw-shadow-lv2, var(--dsw-elevation-panel));
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.acp-approval-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  background: var(--dsw-alias-state-warn-tertiary);
  color: var(--dsw-alias-state-warn-primary);
  font-size: 13px;
  line-height: 18px;
  font-weight: 500;
}

.acp-approval-queue {
  margin-left: auto;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  opacity: 0.88;
}

.acp-review-details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  padding-bottom: 8px;
}

.acp-approval-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  box-sizing: border-box;
  max-height: var(--dsh-composer-text-max-height, 336px);
  overflow-y: auto;
  padding: 12px 16px 0;
}

.acp-approval-headline {
  color: var(--dsw-alias-label-primary);
  font-size: 15px;
  font-weight: 500;
  line-height: 24px;
  overflow-wrap: anywhere;
}

.acp-approval-command {
  color: var(--dsw-alias-label-tertiary);
  font-family: var(--ds-font-family-code, var(--dsw-font-family-mono, ui-monospace, monospace));
  font-size: 13px;
  line-height: 20px;
}

.acp-approval-actions {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  padding: 14px 16px;
}

@media (hover: hover) {
  /* Doubled class outranks the host button's own hover fill. */
  .acp-approval-reject.acp-approval-reject:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-danger);
    color: var(--dsw-alias-state-error-primary);
    --dsh-button-outline-color: transparent;
  }
}

/* --- Docked Queue Card (mirrors QueueDock.module.css) --- */
.acp-queue-dock {
  box-sizing: border-box;
  flex: none;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 2 * var(--dsh-composer-dock-inset, 8px));
  max-width: calc(var(--dsh-composer-card-max-width, 792px) - 2 * var(--dsh-composer-dock-inset, 8px));
  margin: 0 auto calc(0px - var(--dsh-composer-stack-gap, 6px) - 3px);
  padding: 0 var(--dsh-composer-dock-inset, 8px);
}

.acp-queue-panel {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  width: 100%;
  padding: 2px 0;
  border-radius: var(--dsw-radius-lg, 12px) var(--dsw-radius-lg, 12px) 0 0;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.acp-queue-panel::before {
  position: absolute;
  z-index: -1;
  inset: 0;
  border-radius: inherit;
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  content: '';
  pointer-events: none;
}

.acp-queue-panel::after {
  position: absolute;
  inset: 0;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-bottom: none;
  border-radius: inherit;
  content: '';
  pointer-events: none;
}

.acp-queue-header {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 36px;
  padding: 4px 12px;
  border: none;
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.acp-queue-header:disabled {
  cursor: default;
}

.acp-queue-lead {
  display: grid;
  flex: none;
  place-items: center;
  color: var(--dsw-alias-label-tertiary);
}

.acp-queue-count {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  line-height: 24px;
}

.acp-queue-chevron {
  display: grid;
  flex: none;
  place-items: center;
  width: 14px;
  height: 14px;
  color: var(--dsw-alias-label-tertiary);
}

.acp-queue-list {
  max-height: 180px;
  overflow-y: auto;
  margin: 0;
  padding: 0;
  list-style: none;
}

.acp-queue-row {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 36px;
  padding: 4px 5px 4px 12px;
  border-radius: var(--dsw-radius-md, 8px);
}

.acp-queue-row + .acp-queue-row {
  box-shadow: inset 0 1px 0 var(--dsw-alias-border-l1);
}

.acp-queue-attachments {
  display: flex;
  flex: none;
  gap: 4px;
  min-width: 0;
  max-width: 55%;
  overflow: hidden;
}

.acp-queue-row-pending .acp-queue-attachments {
  flex-shrink: 1;
}

.acp-queue-file {
  box-sizing: border-box;
  display: inline-flex;
  flex: 0 1 180px;
  align-items: center;
  gap: 4px;
  min-width: 74px;
  height: 24px;
  padding: 0 6px;
  overflow: hidden;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-base);
}

.acp-queue-file-icon {
  display: inline-flex;
  flex: none;
  width: 16px;
  height: 16px;
}

.acp-queue-file-name {
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-primary-dimmed, var(--dsw-alias-label-secondary));
  font: var(--dsw-font-xs-13);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-queue-header-status {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
  font: var(--dsw-font-xs-13);
  white-space: nowrap;
}

.acp-queue-content {
  flex: 1 1 auto;
  min-width: 0;
}

.acp-queue-recovery {
  box-sizing: border-box;
  display: block;
  width: 100%;
  padding: 4px;
  resize: vertical;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
}

.acp-queue-status {
  display: block;
  overflow-wrap: anywhere;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary);
}

.acp-queue-preview {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary-dimmed, var(--dsw-alias-label-secondary));
}

.acp-queue-editor {
  flex: 1 1 auto;
  min-width: 0;
}

.acp-queue-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
}

.acp-queue-action {
  display: grid;
  flex: none;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 999px;
  corner-shape: round;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}

@media (hover: hover) {
  .acp-queue-action:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.acp-queue-action:disabled {
  cursor: default;
  opacity: 0.45;
}

/* --- Minimized-Question Reopen Strip inside conversation.input.dock --- */
.acp-question-reopen-dock {
  box-sizing: border-box;
  flex: none;
  overflow: hidden;
  margin: 0 auto;
  width: calc(
    100% -
    2 * var(--dsh-composer-side-clearance, 16px) -
    4 * var(--dsh-composer-dock-inset, 8px)
  );
  max-width: calc(
    var(--dsh-composer-card-max-width, 792px) -
    4 * var(--dsh-composer-dock-inset, 8px)
  );
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsw-elevation-panel, var(--dsw-elevation-soft));
}

.acp-question-reopen-btn {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 6px 12px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

@media (hover: hover) {
  .acp-question-reopen-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-question-reopen-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}

.acp-question-reopen-lead {
  display: grid;
  flex: none;
  place-items: center;
  color: var(--dsw-alias-state-business-primary);
}

.acp-question-reopen-title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.acp-question-reopen-preview {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-question-reopen-chevron {
  display: grid;
  flex: none;
  place-items: center;
  margin-left: auto;
  color: var(--dsw-alias-label-tertiary);
}

/* --- Embedded Chip & Model Selectors --- */
.acp-chip-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  max-width: 240px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  cursor: pointer;
}

.acp-chip-btn:disabled {
  color: var(--dsw-alias-label-dimmed, var(--dsw-alias-label-tertiary));
  opacity: 0.6;
  cursor: default;
}

.acp-chip-btn:disabled :is(.acp-model-trigger-effort, .acp-chip-chevron) {
  color: inherit;
}

.acp-chip-icon {
  display: inline-flex;
  flex: none;
  align-items: center;
  color: currentColor;
}

.acp-chip-label {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.acp-chip-chevron {
  flex: none;
  color: var(--dsw-alias-label-caption);
  transition: transform 120ms ease;
}

.acp-chip-chevron-open {
  transform: rotate(180deg);
}

@media (hover: hover) {
  .acp-chip-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.acp-model-trigger {
  max-width: 340px;
  font-weight: 400;
}

.acp-model-trigger-effort {
  flex-shrink: 1000;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-caption);
}

.acp-model-menu[data-model-menu] {
  box-sizing: border-box;
  position: fixed;
  position-area: top span-all;
  position-try-fallbacks: flip-block;
  align-self: safe end;
  justify-self: anchor-center;
  --acp-menu-top: max(12px, var(--dsh-frame-overlay-top, 12px));
  margin: var(--acp-menu-top) 12px 8px;
  z-index: 1100;
  display: flex;
  flex-direction: column;
  width: fit-content;
  height: fit-content;
  min-width: min(240px, calc(100vw - 24px));
  max-width: min(400px, calc(100vw - 24px));
  max-height: min(360px, 100% - var(--acp-menu-top) - 8px);
  overflow-y: auto;
  overscroll-behavior: contain;
  color: var(--dsw-alias-label-primary);
  padding: 4px;
}

.acp-model-menu button:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}

.acp-model-menu:is([data-acp-presets], :has(.acp-model-conflict)) {
  width: min(272px, calc(100vw - 24px));
}

.acp-model-trigger[data-acp-model-conflict] .acp-chip-icon, .acp-model-conflict {
  color: var(--dsw-alias-state-error-primary);
}

.acp-model-conflict {
  order: -2;
  flex: none;
  padding: 6px 8px;
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

@media (pointer: coarse) {
  .acp-model-menu[data-model-menu] { width: min(344px, calc(100vw - 24px)); }
  .acp-model-menu :is(.acp-model-cell, .acp-model-back, .acp-model-option) { min-height: 44px; }
}

.acp-model-cell {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 34px;
  padding: 5px 8px;
  border: 0;
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
}

@media (hover: hover) {
  .acp-model-cell:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-model-cell-lead {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  color: var(--dsw-alias-label-primary);
}

.acp-model-cell-value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
}

.acp-model-cell-chevron {
  flex: none;
  color: var(--dsw-alias-label-caption);
}

.acp-model-back {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 30px;
  margin-bottom: 2px;
  padding: 4px 8px;
  border: 0;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm, 6px) var(--dsw-radius-sm, 6px) 0 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
}

@media (hover: hover) {
  .acp-model-back:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.acp-model-search-row {
  position: relative;
  flex: none;
  margin: 2px 0 3px;
}

/* Keeps padding and border inside 100% width and outranks host Input padding. */
.acp-model-search-row .acp-model-search {
  box-sizing: border-box;
  width: 100%;
  padding-right: 28px;
}

.acp-model-search-clear {
  position: absolute;
  top: 50%;
  right: 4px;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  corner-shape: round;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

@media (hover: hover) {
  .acp-model-search-clear:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-model-options {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
}

.acp-model-group + .acp-model-group {
  margin-top: 4px;
}

.acp-model-group-label {
  padding: 4px 8px 2px;
  color: var(--dsw-alias-label-caption);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
}

.acp-model-option {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 5px 8px;
  border: 0;
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  line-height: 18px;
  text-align: left;
  cursor: pointer;
}

@media (hover: hover) {
  .acp-model-option:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-model-option-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-model-option-check {
  display: inline-flex;
  flex: none;
  width: 16px;
  justify-content: center;
  color: var(--dsw-alias-label-primary);
}

.acp-model-empty {
  padding: 8px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 18px;
}

/* Collapse chip labels inside narrow composer toolbars. */
@container (max-width: 560px) {
  [data-composer-card] [data-slot="conversation.input.left"] .acp-chip-label {
    display: none;
  }
}

[data-composer-card] [data-model-compact] .acp-model-trigger :is(.acp-chip-label, .acp-model-trigger-effort, .acp-chip-chevron) {
  display: none;
}

/* --- Activity Hub Notices inside conversation.composer.dock --- */
[data-composer-dock]:has(.acp-dock-notice) {
  flex-wrap: wrap;
  row-gap: 6px;
}

.acp-dock-notice {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
}

/* Higher specificity overrides body-inserted ComposerNotice drawer-tab styling. */
[data-composer-dock] .acp-dock-notice .diu-notice {
  flex-direction: row;
  padding-top: 0;
  overflow: visible;
}

[data-composer-dock] .acp-dock-notice .diu-notice > button {
  width: auto;
  max-width: min(360px, 100vw - 32px);
  min-height: 26px;
  margin: 0;
  padding: 2px 10px;
  gap: 6px;
  border-bottom: 1px solid color-mix(in srgb, currentColor 26%, transparent);
  border-radius: 999px;
  corner-shape: round;
  font-size: 12px;
  line-height: 20px;
  box-shadow: none;
}

[data-composer-dock] .acp-dock-notice .diu-notice > button[aria-expanded='false']::before {
  display: none;
}

[data-composer-dock] .acp-dock-notice .diu-notice > button svg {
  width: 14px;
  height: 14px;
}

/* --- Read-Only & Resume-Error Banners inside conversation.input.dock --- */
.acp-readonly-lead {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.acp-readonly-wrap {
  display: flex;
  justify-content: center;
  padding: 0 var(--dsh-composer-side-clearance, 16px);
}

.acp-readonly-banner,
.acp-resume-error-strip {
  width: 100%;
  max-width: var(--dsh-composer-card-max-width, 792px);
  box-sizing: border-box;
  padding: 12px 14px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}

.acp-resume-error-strip {
  padding: 9px 12px;
  border-color: var(--dsw-alias-state-warning-border, var(--dsw-alias-border-l2));
}

.acp-readonly-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

/* --- Shared Session Dialogs --- */
.acp-loading-row {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
}

.acp-modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.acp-rename-form {
  display: grid;
  gap: 8px;
}

.acp-settings-load-error {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
  padding: 16px;
  color: var(--dsw-alias-state-error-primary);
  font-size: 13px;
  line-height: 1.5;
}

.acp-settings-load-error p {
  margin: 0;
  overflow-wrap: anywhere;
}

/* Doubled class outranks the host button's own text color. */
.acp-danger.acp-danger {
  color: var(--dsw-alias-state-error-primary);
}

.acp-danger-btn.acp-danger-btn {
  color: var(--dsw-alias-state-error-primary);
  --dsh-button-outline-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
  --dsw-alias-interactive-bg-hover: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent);
}

@media (hover: hover) {
  .acp-danger-btn.acp-danger-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);
  }
}

.acp-release-dialog {
  display: grid;
  gap: 12px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 1.5;
}

.acp-release-dialog p {
  margin: 0;
}

.acp-release-delete {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 6px;
  color: var(--dsw-alias-state-error-primary);
  overflow-wrap: anywhere;
}

.acp-release-delete > svg {
  margin-top: calc((1lh - 14px) / 2);
}

.acp-release-blockers {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, transparent);
}

.acp-release-blockers ul {
  display: grid;
  gap: 2px;
  margin: 0;
  padding-left: 18px;
  color: var(--dsw-alias-label-primary);
}

.acp-release-error {
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-bg-layer-2, transparent));
  overflow-wrap: anywhere;
}

/* --- Header Badge & Wake Banner --- */
/* Mirrors native AgentPresetLabel.module.css: quiet passive chrome beside the title. */
.acp-header-badge {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 180px;
  height: 22px;
  padding: 0 6px 0 4px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-fill-tsp-secondary);
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 12px;
  line-height: 22px;
  white-space: nowrap;
  overflow: hidden;
}

.acp-header-badge-icon {
  flex: none;
}

.acp-header-badge-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

@container (max-width: 540px) {
  .acp-header-badge {
    display: none;
  }
}

.acp-wake-banner {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-end;
  padding: 2px 8px;
  margin-bottom: 4px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.1));
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}

/* --- Native-aligned ACP Question Answering Dock & Panel --- */
.acp-question-frame {
  display: flex;
  justify-content: center;
  padding: 6px calc(var(--dsh-composer-side-clearance, 16px) + 16px) 10px;
}

.acp-question-card {
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: var(--dsh-chat-content-width, var(--dsh-composer-card-max-width, 760px));
  max-height: min(60vh, 520px);
  padding: 0 0 10px;
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l2-darkmode-thin, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-xl, 16px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1));
  box-shadow: var(--dsw-elevation-panel);
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.acp-question-card,
.acp-question-card * {
  box-sizing: border-box;
}

.acp-question-card-minimized {
  max-height: none;
}

.acp-question-card-minimized .acp-question-header {
  padding-bottom: 14px;
}

.acp-question-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 16px 0 24px;
}

.acp-question-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  font-weight: 500;
}

.acp-question-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-question-header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  margin-left: auto;
}

.acp-question-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;
}

.acp-question-prompt {
  padding: 10px 24px 6px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.acp-question-detail {
  padding: 0 24px 8px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.acp-question-options {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 12px;
}

.acp-question-option-row {
  position: relative;
  display: flex;
  align-items: stretch;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-md, 10px);
  transition: background-color 120ms ease, border-color 120ms ease;
}

@media (hover: hover) {
  .acp-question-option-row:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-question-option-selected {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l2);
}

.acp-question-option {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 34px 8px 8px;
  border: none;
  border-radius: var(--dsw-radius-md, 10px);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.acp-question-number {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-top: 2px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.acp-question-checkbox {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin: 4px 2px 0;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-on-color);
}

.acp-question-checkbox-checked {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-on-color);
}

.acp-question-option-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.acp-question-option-label {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  line-height: 24px;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
}

.acp-question-rec {
  font-style: normal;
  font-size: 11px;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-state-business-tertiary, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-state-business-primary);
}

.acp-question-option-desc {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}

.acp-question-option-desc-expanded {
  display: block;
  -webkit-line-clamp: unset;
}

.acp-question-desc-toggle {
  position: absolute;
  top: 8px;
  right: 6px;
}

.acp-question-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

@media (hover: hover) {
  .acp-question-icon-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-question-icon-btn:disabled {
  cursor: default;
  opacity: 0.4;
}

.acp-question-custom-row {
  box-sizing: border-box;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  min-height: 40px;
  flex-shrink: 0;
  padding: 8px 12px 8px 8px;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-md, 10px);
  transition: background-color 120ms ease, border-color 120ms ease;
}

@media (hover: hover) {
  .acp-question-custom-row:hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-question-custom-row:focus-within:not(.acp-question-custom-yielded),
.acp-question-custom-active {
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l2);
}

.acp-question-field-input {
  box-sizing: border-box;
  min-width: 0;
  max-height: 144px;
  field-sizing: content;
  resize: none;
  overflow-y: auto;
  border: none;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  caret-color: var(--dsw-alias-state-business-primary);
  font: inherit;
  font-size: 14px;
  line-height: 24px;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.acp-question-field-input::placeholder {
  color: var(--dsw-alias-label-caption);
}

.acp-question-custom-inline {
  flex: 1;
  min-height: 24px;
  padding: 0;
}

.acp-question-custom-block {
  min-height: 64px;
  flex-shrink: 0;
  margin: 0 12px;
  padding: 8px 12px;
  border: 0.5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-bg-module-platform, transparent);
}

.acp-question-custom-block:focus {
  border-color: var(--dsw-alias-state-business-primary);
}

.acp-question-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
  margin-top: 12px;
  padding: 0 24px 0 19px;
}

.acp-question-pager {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.acp-question-progress {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}

.acp-question-feedback {
  flex: 1;
  min-height: 16px;
  color: var(--dsw-alias-state-error-primary);
  font-size: 11px;
  line-height: 16px;
  text-align: right;
}

.acp-question-footer-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

/* Shared InteractionPanel body for QuestionReview, reusing panel --sub/--hover vars. */
.acp-question-panel-body { line-height: 1.5; padding: 1px 0 4px; text-align: start }
.acp-question-panel-body .acp-question-caption, .acp-question-panel-body small { display: block; color: var(--sub); font-size: 13px }
.acp-question-panel-body h3 { font: inherit; font-weight: 500; margin: 4px 0 10px; white-space: pre-wrap; overflow-wrap: anywhere }
.acp-question-panel-body label { display: flex; align-items: flex-start; gap: 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; margin-block: 6px; padding: 9px 12px; cursor: pointer; white-space: pre-wrap }
@media (hover: hover) {
  .acp-question-panel-body label:hover { background: var(--hover) }
}
.acp-question-panel-body label:has(:checked) { background: var(--hover); border-color: var(--dsw-alias-border-l3) }
.acp-question-panel-body input { flex: none; margin: 3px 0; inline-size: 15px; block-size: 15px; accent-color: var(--dsw-alias-button-primary-fill) }
.acp-question-panel-body em { margin-inline-start: 6px; font: inherit; font-size: 12px; color: var(--sub) }
.acp-question-panel-body textarea { display: block; width: 100%; box-sizing: border-box; padding: 9px 12px; margin-top: 10px; font: inherit; color: inherit; background: transparent; field-sizing: content; resize: vertical; min-height: 42px; max-height: 25vh; border: 1px solid var(--dsw-alias-border-l3); border-radius: 12px }
.acp-question-panel-body button.acp-question-dismiss { margin-top: 8px; color: var(--sub); padding: 3px 5px; font-size: 12px }
@media (hover: hover) {
  .acp-question-panel-body button.acp-question-dismiss:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary) }
}

@media (pointer: coarse) {
  .acp-question-field-input,
  .acp-question-panel-body input,
  .acp-question-panel-body textarea {
    font-size: 16px;
  }
}

@media (max-width: 720px) {
  .acp-question-header {
    padding: 10px 12px 0 18px;
  }

  .acp-question-prompt {
    padding: 8px 18px 4px;
  }

  .acp-question-detail {
    padding: 0 18px 6px;
  }

  .acp-question-options {
    padding: 4px 8px;
  }

  .acp-question-option,
  .acp-question-custom-row {
    padding: 8px 6px;
  }

  .acp-question-desc-toggle {
    right: 2px;
  }

  .acp-question-footer {
    align-items: flex-end;
    padding: 0 10px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .acp-question-option-row,
  .acp-question-custom-row {
    transition: none;
  }
}

/* --- ACP Tool Fallback Row (tool.call.toolview key="acp_tool") --- */
.acp-tool-row {
  display: flex;
  flex-direction: column;
}

.acp-tool-row .acp-tool-leading {
  flex-shrink: 0;
}

.acp-tool-row .acp-tool-title {
  font-weight: 400;
}

.acp-tool-row .acp-tool-sep {
  flex: none;
  width: 2px;
  height: 2px;
  border-radius: 999px;
  corner-shape: round;
  margin: 0 8px;
  background: var(--dsw-alias-label-caption);
}

.acp-tool-row .acp-tool-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
}

.acp-tool-row .acp-tool-summary[data-state='error'] {
  color: var(--dsw-alias-state-error-primary);
}

.acp-tool-row .acp-tool-summary[data-state='stopped'] {
  color: var(--dsw-alias-state-warn-label);
}

.acp-tool-row .acp-tool-file-link {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin: 0;
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  text-align: left;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  color: inherit;
  text-decoration: underline dotted;
  text-decoration-color: currentColor;
  text-decoration-thickness: 1px;
  text-underline-offset: 3px;
  cursor: pointer;
}

.acp-tool-row .acp-tool-diff-stat {
  flex: none;
  margin-left: 10px;
  font-family: var(--ds-font-family-code);
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 2px);
  transform: translateY(0.5px);
}

.acp-tool-row .acp-tool-disclosure-row[aria-expanded='true'] .acp-tool-diff-added {
  color: var(--dsw-alias-state-success-primary);
}

.acp-tool-row .acp-tool-disclosure-row[aria-expanded='true'] .acp-tool-diff-removed {
  color: var(--dsw-alias-state-error-primary);
}

@media (hover: hover) {
  .acp-tool-row .acp-tool-disclosure-row:hover .acp-tool-diff-added {
    color: var(--dsw-alias-state-success-primary);
  }

  .acp-tool-row .acp-tool-disclosure-row:hover .acp-tool-diff-removed {
    color: var(--dsw-alias-state-error-primary);
  }

  .acp-tool-row .acp-tool-file-link:hover {
    color: var(--dsw-alias-label-secondary);
  }
}

.acp-tool-row .acp-tool-body {
  display: flex;
  flex-direction: column;
}

.acp-tool-row .acp-tool-diff-body {
  margin: 4px 0 4px 4px;
}

.acp-tool-row .acp-tool-io-card {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  column-gap: 14px;
  margin: 4px 0 4px 4px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-markdown-code-block);
  font: var(--dsw-font-markdown-code-block-small);
}

.acp-tool-row .acp-tool-io-section {
  display: grid;
  grid-column: 1 / -1;
  grid-template-columns: subgrid;
  align-items: baseline;
  padding: 12px 16px;
  max-height: 150px;
  overflow-y: auto;
}

.acp-tool-row .acp-tool-io-label {
  position: sticky;
  top: 0;
  align-self: start;
  color: var(--dsw-alias-label-caption);
  -webkit-user-select: none;
  user-select: none;
}

.acp-tool-row .acp-tool-io-divider {
  grid-column: 1 / -1;
  height: 0.5px;
  background: var(--dsw-alias-border-l2);
}

.acp-tool-row .acp-tool-io-text {
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-label-secondary);
}

.acp-tool-row .acp-tool-io-text[data-error] {
  color: var(--dsw-alias-state-error-primary);
}

/* --- Session Panel Activity Details Drawer (mounted once at plugin level) --- */
.acp-activity-details {
  min-width: 0;
  margin: 0 6px 6px;
  padding: 8px 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 1.45;
}

.acp-activity-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-block-end: 6px;
  color: var(--dsw-alias-label-secondary);
  font-weight: 500;
}

.acp-activity-state[data-state=starting],
.acp-activity-state[data-state=running] {
  color: var(--dsw-alias-state-business-primary);
}

.acp-activity-state[data-state=timeout],
.acp-activity-state[data-state=error],
.acp-activity-state[data-state=refusal],
.acp-activity-state[data-state=max-tokens] {
  color: var(--dsw-alias-state-error-primary);
}

.acp-activity-details dl {
  display: grid;
  grid-template-columns: fit-content(40%) minmax(0, 1fr);
  gap: 4px 12px;
  margin: 0;
}

.acp-activity-details dt,
.acp-activity-details dd {
  min-width: 0;
  overflow-wrap: anywhere;
}

.acp-activity-details dt {
  color: var(--dsw-alias-label-secondary);
}

.acp-activity-details dd {
  margin: 0;
  font-variant-numeric: tabular-nums;
}

.acp-activity-details .acp-prompt-label,
.acp-activity-details .acp-prompt {
  grid-column: 1 / -1;
}

.acp-activity-details .acp-prompt {
  margin-block-end: 4px;
  white-space: pre-wrap;
  font-variant-numeric: normal;
}
`
