/**
 * Token-only native-surface stylesheets for the Scheme B ACP Sessions main
 * panel and activity hub controls.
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

.acp-main[data-phase='active'] {
  overflow: hidden;
}

.acp-main[data-phase='hero'] {
  isolation: isolate;
}

/* Blank-session transparent header (mirrors ConversationRoot .header.headerBlank + .titleRow). */
.acp-hero-header {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  flex: none;
  box-sizing: border-box;
  min-height: 0;
  padding: 10px 28px 0 20px;
  border-bottom: none;
}

/* Narrow Web/Windows drawer already pads [data-global-panel] by max(0px, 48px - top-clearance)
   in AppFrame; skip the duplicate header and absorb the 8px excess into bottom centering offset
   so the Hero lands at the exact same vertical position as native ConversationHeader (40px). */
[data-sidebar-drawer] [data-global-panel] .acp-hero-header {
  display: none;
}

[data-sidebar-drawer] [data-global-panel] .acp-composer-hero-stack {
  padding-bottom: calc(32px + max(0px, calc(48px - var(--dsh-frame-top-clearance, 0px))) - 40px);
}

html[data-platform='darwin'] [data-sidebar-drawer] [data-global-panel] .acp-hero-header {
  display: grid;
}

html[data-platform='darwin'] [data-sidebar-drawer] [data-global-panel] .acp-composer-hero-stack {
  padding-bottom: 32px;
}

.acp-hero-title-row {
  grid-column: 2;
  display: flex;
  align-items: center;
  gap: 0;
  min-height: 30px;
  padding-inline-start: max(0px, calc(var(--dsh-frame-leading-clearance, 0px) - 20px));
}

/* --- Body & Unified Scrollport (mirrors ConversationRoot .body / .scrollBody) --- */
.acp-body {
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  container-type: inline-size;

  --dsh-chat-content-width: var(
    --dsh-chat-user-width,
    clamp(680px, calc(var(--dsh-conversation-column-width, 100cqw) * 0.64), 880px)
  );
  --dsh-composer-card-max-width: calc(var(--dsh-chat-content-width) + 32px);
  --dsh-composer-side-clearance: 16px;
  --dsh-composer-dock-inset: 8px;
  --dsh-composer-text-max-height: 336px;
}

.acp-scroll-body {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  margin-right: 2px;
  overflow-y: auto;
  overflow-x: clip;
  overscroll-behavior-y: contain;
  scrollbar-gutter: stable;
}

.acp-main[data-phase='hero'] .acp-scroll-body {
  justify-content: center;
  overflow-y: auto;
}

.acp-scroll-body::-webkit-scrollbar-track {
  margin: 2px;
}

.acp-entry {
  min-width: 0;
}

.acp-stat-details {
  display: grid;
  grid-template-columns: minmax(76px, auto) minmax(0, 1fr);
  gap: 6px 16px;
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
}

.acp-stat-details dt,
.acp-stat-details dd {
  min-width: 0;
  margin: 0;
}

.acp-stat-details dd {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.acp-stat-route {
  overflow-wrap: anywhere;
}

/* --- Sticky Composer Seat & Stack (mirrors ConversationRoot .composerSeat / .composerStack) --- */
.acp-composer-seat {
  position: sticky;
  bottom: 0;
  margin-top: auto;
  display: flex;
  flex: none;
  flex-direction: column;
  z-index: 9;
  will-change: transform;
  overflow-anchor: none;
  padding-top: 12px;
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--dsw-alias-bg-base) 0%, transparent) 0px,
    var(--dsw-alias-bg-base) 36px
  );
}

.acp-composer-stack {
  --dsh-composer-stack-gap: 6px;
  display: flex;
  flex-direction: column;
  gap: var(--dsh-composer-stack-gap);
}


/* --- Docked Approval Card (mirrors ApprovalPanel.module.css) --- */
.acp-approval-dock {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 4px calc(var(--dsh-composer-side-clearance) + 16px) 4px;
}

.acp-approval-card {
  overflow: hidden;
  width: 100%;
  max-width: var(--dsh-chat-content-width);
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
  max-height: var(--dsh-composer-text-max-height);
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
  .acp-approval-reject:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-danger);
    color: var(--dsw-alias-state-error-primary);
    --dsh-button-outline-color: transparent;
  }
}

/* --- Docked Plan Strip (mirrors TodoPanel.module.css) --- */
.acp-todo-dock {
  box-sizing: border-box;
  flex: none;
  overflow: hidden;
  margin: 0 auto;
  width: calc(
    100% -
    2 * var(--dsh-composer-side-clearance) -
    4 * var(--dsh-composer-dock-inset)
  );
  max-width: calc(
    var(--dsh-composer-card-max-width) -
    4 * var(--dsh-composer-dock-inset)
  );
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsw-elevation-panel, var(--dsw-elevation-soft));
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

.acp-todo-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 6px 12px;
}

.acp-todo-header {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 0;
  border: none;
  background: transparent;
  text-align: left;
  font: inherit;
  cursor: pointer;
}

.acp-todo-lead {
  display: grid;
  flex: none;
  place-items: center;
  color: var(--dsw-alias-label-tertiary);
}

.acp-todo-title {
  flex: none;
  font-size: 13px;
  line-height: 24px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.acp-todo-progress {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
  color: var(--dsw-alias-label-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-todo-chevron {
  display: grid;
  flex: none;
  place-items: center;
  color: var(--dsw-alias-label-tertiary);
}

.acp-todo-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 180px;
  overflow-y: auto;
}

.acp-todo-item {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary);
}

.acp-todo-item[data-status='completed'] {
  color: var(--dsw-alias-label-tertiary);
}

.acp-todo-glyph {
  display: grid;
  flex: none;
  place-items: center;
  width: 16px;
  height: 16px;
}

.acp-todo-content {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* --- Docked Queue Card (mirrors QueueDock.module.css) --- */
.acp-queue-dock {
  box-sizing: border-box;
  flex: none;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance) - 2 * var(--dsh-composer-dock-inset));
  max-width: calc(var(--dsh-composer-card-max-width) - 2 * var(--dsh-composer-dock-inset));
  margin: 0 auto calc(0px - var(--dsh-composer-stack-gap) - 3px);
  padding: 0 var(--dsh-composer-dock-inset);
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

.acp-queue-preview {
  flex: 1 1 auto;
  min-width: 0;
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

/* --- Native Floating Composer Card (mirrors InputBar.module.css) --- */
.acp-composer-wrap {
  position: relative;
  z-index: 1;
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 var(--dsh-composer-side-clearance) 4px;
}

.acp-composer-card {
  box-sizing: border-box;
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width);
  padding-top: 8px;
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-panel, 16px);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1));
  box-shadow: var(--dsw-elevation-soft);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}

@media (pointer: coarse) {
  .acp-composer-card {
    font-size: max(16px, var(--dsh-content-font-size, 14px));
  }
}

.acp-composer-scroll {
  max-height: var(--dsh-composer-text-max-height);
  overflow-y: auto;
  margin-right: 4px;
}

.acp-composer-scroll::-webkit-scrollbar-track {
  margin-top: 8px;
}

.acp-composer-card textarea {
  box-sizing: border-box;
  display: block;
  width: 100%;
  min-height: 36px;
  max-height: var(--dsh-composer-text-max-height);
  padding: 4px 8px 0 14px;
  resize: none;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  caret-color: var(--dsw-alias-state-business-primary);
  font-family: var(--dsw-font-family, inherit);
  font-size: inherit;
  line-height: inherit;
  overflow-y: auto;
}

.acp-composer-hero textarea {
  min-height: 52px;
}

.acp-composer-card textarea::placeholder {
  color: var(--dsw-alias-label-caption);
}

.acp-composer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding: 4px 8px 8px;
  min-width: 0;
  container-type: inline-size;
}

.acp-composer-row-voice {
  box-sizing: border-box;
  flex-wrap: nowrap;
  gap: 10px;
}

.acp-composer-tools,
.acp-composer-trailing {
  display: flex;
  align-items: center;
  min-width: 0;
  gap: 12px;
}

.acp-composer-tools:empty {
  display: none;
}

.acp-composer-trailing {
  flex: none;
  margin-left: auto;
}

.acp-composer-row[data-model-compact] .acp-model-trigger :is(.acp-chip-label, .acp-model-trigger-effort, .acp-chip-chevron) {
  display: none;
}

@container (max-width: 560px) {
  .acp-composer-tools,
  .acp-composer-trailing {
    gap: 8px;
  }
  .acp-composer-tools .acp-chip-label,
  .acp-composer-trailing .acp-chip-btn:not(.acp-model-trigger) .acp-chip-label {
    display: none;
  }
}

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

/* Dim the whole trigger together; caption-colored parts would otherwise outshine the dimmed label. */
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

.acp-model-menu {
  min-width: min(240px, calc(100vw - 24px));
  max-width: min(400px, calc(100vw - 24px));
  padding: 4px;
}

.acp-model-sheet {
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-height: min(340px, calc(100dvh - 96px));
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

.acp-model-search {
  width: 100%;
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

/* --- Native Voice Dictation Trigger & Capture Row (mirrors VoiceInput.module.css) --- */
.acp-voice-trigger {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

@media (hover: hover) {
  .acp-voice-trigger:hover:not(:disabled, [aria-disabled="true"]) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.acp-voice-trigger:disabled {
  opacity: 0.45;
  cursor: default;
}

.acp-voice-trigger[aria-disabled="true"] {
  cursor: default;
}

.acp-voice-trigger[data-voice-action="warning"] svg {
  color: var(--dsw-alias-state-warn-primary);
}

.acp-voice-capture {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 1;
  min-width: 0;
}

.acp-voice-round {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-specific-selector, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}

@media (hover: hover) {
  .acp-voice-round:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-solid, var(--dsw-alias-interactive-bg-hover));
  }
}

.acp-voice-round:disabled {
  opacity: 0.45;
  cursor: default;
}

.acp-voice-timer {
  flex: none;
  font-size: 12px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}

.acp-voice-waveform {
  display: block;
  flex: 1;
  width: 0;
  min-width: 24px;
  height: 24px;
  color: var(--dsw-alias-label-secondary);
}

.acp-voice-message {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}

.acp-voice-message-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (hover: hover) {
  .acp-chip-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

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
  .acp-send:hover:not(:disabled) {
    background: var(--dsw-alias-button-info-hover, var(--dsw-alias-button-info-fill));
  }
}

.acp-send:disabled {
  opacity: 0.4;
  cursor: default;
}

.acp-send[data-sending]:disabled {
  opacity: 1;
  cursor: progress;
}

.acp-send.acp-queue-send {
  background: var(--dsw-specific-selector, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary);
}

@media (hover: hover) {
  .acp-send.acp-queue-send:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover-solid, var(--dsw-alias-interactive-bg-hover));
  }
}

.acp-send.acp-stop[data-force-stop] {
  background: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-label-on-color);
}

/* --- Composer Bottom Dock & ContextMeter (mirrors InputBar .dock + ContextMeter.module.css) --- */
.acp-composer-dock {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 8px 12px;
  max-width: 100%;
  min-height: calc(22px + var(--dsh-content-font-delta-secondary, 0px));
  padding-top: 4px;
}

.acp-runtime-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 1px 6px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 20px;
  user-select: none;
}

.acp-recipient {
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-weight: 500;
}

.acp-runtime-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex: none;
  background: var(--dsw-alias-label-quaternary, var(--dsw-alias-border-l2));
}

.acp-runtime-status[data-acp-runtime="live"] .acp-runtime-dot {
  background: var(--dsw-alias-state-success-primary, #30a46c);
}

.acp-runtime-status[data-acp-runtime="memory"] .acp-runtime-dot {
  background: var(--dsw-alias-state-warning-primary, #e5933a);
}

.acp-runtime-status[data-acp-runtime="starting"] .acp-runtime-dot {
  background: var(--dsw-alias-state-business-primary, #3b82f6);
}

.acp-context-root {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.acp-context-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: 12px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}

@media (hover: hover) {
  .acp-context-trigger:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}

.acp-context-track {
  fill: none;
  stroke: var(--dsw-alias-border-l1);
  stroke-width: 1.75;
}

.acp-context-fill {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linecap: round;
}

.acp-context-panel {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 50%;
  transform: translateX(-50%);
  z-index: 1100;
  box-sizing: border-box;
  width: max-content;
  min-width: min(260px, calc(100vw - 24px));
  max-width: min(400px, calc(100vw - 24px));
  padding: 14px 16px;
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  box-shadow: var(--dsw-elevation-prominent, var(--dsw-elevation-panel));
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  cursor: default;
}

.acp-context-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 14px;
}

.acp-context-percent {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.acp-context-figures {
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}

.acp-context-bar {
  display: flex;
  margin: 10px 0 12px;
  height: 4px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-interactive-bg-hover);
  overflow: hidden;
}

.acp-context-segment {
  flex: none;
  min-width: 2px;
  height: 100%;
  border-radius: 1px;
  background: var(--dsw-alias-state-business-primary, var(--dsw-alias-label-secondary));
}

.acp-readonly-lead {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.acp-spin-icon {
  animation: acp-icon-spin 800ms linear infinite;
}

@keyframes acp-icon-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .acp-spin-icon {
    animation-duration: 2400ms;
  }
}

.acp-readonly-wrap {
  display: flex;
  justify-content: center;
  padding: 0 var(--dsh-composer-side-clearance) 12px;
}

.acp-readonly-banner,
.acp-resume-error-strip {
  width: 100%;
  max-width: var(--dsh-composer-card-max-width);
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

/* --- Native Hero Stage (mirrors ConversationRoot.module.css + HeroShell.module.css + AgentPresetSeat.module.css) --- */
.acp-hero {
  display: flex;
  flex: none;
  flex-direction: column;
  min-width: 0;
  --dsh-composer-text-max-height: 336px;
}

.acp-composer-hero-stack {
  display: flex;
  flex-direction: column;
  align-self: center;
  gap: 8px;
  padding-bottom: 32px;
  width: min(calc(var(--dsh-composer-card-max-width) + 2 * var(--dsh-composer-side-clearance)), 100%);
  z-index: 1;
}

.acp-hero-shell {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  min-width: 0;
  padding: 0 24px;
}

.acp-hero-shell-stack {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width);
  overflow: visible;
}

.acp-hero-shell-spacer {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  overflow: visible;
}

.acp-hero-headline {
  display: flex;
  flex-wrap: wrap;
  column-gap: 10px;
  row-gap: 12px;
  align-items: center;
  justify-content: center;
  font-size: 26px;
  line-height: 32px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}

.acp-fish-hitbox {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
}

.acp-fish {
  display: block;
  overflow: visible;
  transform-origin: 50% 60%;
  color: var(--dsw-alias-label-primary);
}

@keyframes acp-hero-fish-swim {
  0%,
  100% {
    transform: none;
  }
  35% {
    transform: rotate(-4deg) translate(-0.4px, -0.9px);
  }
  70% {
    transform: rotate(1.6deg) translate(0.3px, 0.2px);
  }
}

@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  .acp-fish-hitbox:hover .acp-fish {
    animation: acp-hero-fish-swim 1.6s ease-in-out infinite;
  }
}

.acp-hero-title-group {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  column-gap: 7px;
  row-gap: 4px;
  min-width: 0;
}

.acp-hero-badge {
  align-self: flex-start;
  margin-top: 2px;
  padding: 1px 7px 0;
  border: 0.5px solid var(--dsw-alias-interactive-bg-hover);
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-label-primary-bluish);
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  white-space: nowrap;
}

.acp-hero-workspace-row {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  margin-top: 4px;
  padding: 0 16px 0 20px;
}

.acp-hero-workspace {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 4px;
  max-width: min(100%, 360px);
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
  cursor: pointer;
}

.acp-hero-workspace[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
}

@media (hover: hover) {
  .acp-hero-workspace:not(:disabled):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-hero-workspace:disabled {
  cursor: default;
  opacity: 0.6;
}

.acp-hero-agent-anchor {
  display: inline-flex;
  min-width: 54px;
  max-width: 100%;
}

.acp-hero-agent {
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

.acp-hero-agent[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
}

@media (hover: hover) {
  .acp-hero-agent:not(:disabled):not(.acp-hero-profile-static):hover {
    background: var(--dsw-alias-interactive-bg-hover);
  }
}

.acp-hero-agent:disabled {
  cursor: default;
  color: var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary));
}

.acp-hero-profile-static {
  cursor: default;
}

.acp-hero-folder {
  flex: none;
  color: var(--dsw-alias-label-primary);
}

.acp-hero-workspace-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-hero-chevron {
  flex: none;
  color: var(--dsw-alias-label-caption);
}

.acp-hero-options {
  display: flex;
  flex: none;
  align-items: center;
  gap: 2px;
  min-width: 0;
  margin-left: auto;
}

.acp-hero-options:empty {
  display: none;
}

.acp-hero-input-wrap {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 var(--dsh-composer-side-clearance);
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
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.acp-hero-stage-btn-loaded {
  color: var(--dsw-alias-label-primary);
}

@media (hover: hover) {
  .acp-hero-stage-btn:not(:disabled):hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-primary);
  }
}

.acp-hero-stage-btn:disabled {
  cursor: default;
  opacity: 0.5;
}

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
}

.acp-danger {
  color: var(--dsw-alias-state-error-primary);
}

/* --- Collapsed-Sidebar Top-Left New ACP Session Action --- */
[data-dsh-acp-collapsed-new-mount] {
  display: inline-flex;
  align-items: center;
  flex: none;
  margin-inline-start: 8px;
  -webkit-app-region: no-drag;
}

[data-dsh-acp-collapsed-new-windows] {
  position: fixed;
  top: calc((var(--dsh-windows-titlebar-height, 38px) - 28px) / 2);
  left: 84px;
  z-index: 30;
  display: inline-flex;
  align-items: center;
  -webkit-app-region: no-drag;
}

[data-dsh-acp-collapsed-new-rail] {
  display: flex;
  justify-content: center;
  width: 100%;
  margin: 0 0 12px;
  flex: none;
}

[data-dsh-acp-collapsed-new-rail]:has(+ [data-dsh-collapsed-sidebar-status-rail]) {
  margin-bottom: 4px;
}

.acp-collapsed-new-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}

.acp-collapsed-new-btn[data-layout='rail'] {
  width: 36px;
  height: 36px;
  border-radius: var(--dsw-radius-md);
  color: var(--dsw-alias-label-primary);
}

@media (hover: hover) {
  .acp-collapsed-new-btn:hover {
    background-color: var(--dsw-alias-interactive-bg-hover);
  }
}

[data-platform='darwin']:not([data-fullscreen]) .acp-collapsed-new-btn[data-layout='rail'] {
  background: var(--dsw-specific-sidebar-glass-collapsed-fill);
}

@media (hover: hover) {
  [data-platform='darwin']:not([data-fullscreen]) .acp-collapsed-new-btn[data-layout='rail']:hover {
    background: var(--dsw-specific-sidebar-glass-collapsed-hover);
  }
}

.acp-collapsed-new-btn:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}

.acp-new-chat-icon {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
}

.acp-new-chat-icon[data-size='rail'] {
  width: 18px;
  height: 18px;
}

.acp-new-chat-icon-base {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  -webkit-mask-image: radial-gradient(circle at 14px 14px, transparent 5.2px, #000 5.7px);
  mask-image: radial-gradient(circle at 14px 14px, transparent 5.2px, #000 5.7px);
}

.acp-new-chat-icon[data-size='rail'] .acp-new-chat-icon-base {
  -webkit-mask-image: radial-gradient(circle at 15.5px 15.5px, transparent 5.7px, #000 6.2px);
  mask-image: radial-gradient(circle at 15.5px 15.5px, transparent 5.7px, #000 6.2px);
}

.acp-new-chat-icon-badge {
  position: absolute;
  right: -3px;
  bottom: -3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}

/* --- Native conversation takeover controls --- */
.acp-native-composer-seat {
  position: relative;
  width: 100%;
  padding-top: 4px;
}

.acp-release-btn {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  margin-left: auto;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.acp-release-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.acp-release-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.acp-header-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, transparent);
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
}

.acp-header-menu-btn {
  cursor: pointer;
}

.acp-header-menu-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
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
`
