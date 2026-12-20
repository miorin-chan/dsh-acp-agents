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

/* Single-row panel tabs, aligned with the Repo Atelier workbench. */
.acp-main-header {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
  min-width: 0;
  height: 44px;
  padding: 0 12px 0 max(10px, var(--dsh-frame-leading-clearance, 0px));
  border-bottom: 0.5px solid var(--dsw-alias-border-l3);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  user-select: none;
}
[data-platform='darwin'] .acp-main-header {
  height: var(--dsh-frame-top-clearance, 48px);
  padding-top: 3px;
  -webkit-app-region: drag;
}
.acp-tabs, .acp-tab-add, .acp-header-utilities { -webkit-app-region: no-drag; }
.acp-tabs {
  display: flex;
  min-width: 0;
  gap: 8px;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scroll-padding-inline: 20px;
  scrollbar-width: none;
}
.acp-tabs[data-left] { --acp-left: 20px; }
.acp-tabs[data-right] { --acp-right: 20px; }
.acp-tabs:is([data-left], [data-right]) {
  mask-image: linear-gradient(to right, transparent, black var(--acp-left, 0px),
    black calc(100% - var(--acp-right, 0px)), transparent);
}
.acp-tab {
  position: relative;
  display: flex;
  align-items: center;
  flex: none;
  max-width: 100%;
  color: var(--dsw-alias-label-secondary);
  border-radius: var(--dsw-radius-sm, 8px);
}
.acp-tab:not([data-selected]) + .acp-tab:not([data-selected])::before {
  content: '';
  position: absolute;
  inset-inline-start: -4px;
  height: 14px;
  border-inline-start: 0.5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l3));
}
.acp-tab[data-selected] {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-markdown-tag, var(--dsw-alias-interactive-bg-active));
  font-weight: 500;
}
.acp-tab [role='tab'], .acp-tab-close, .acp-tab-add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  height: 28px;
  padding: 0;
  background: transparent;
  border: 0;
  border-radius: var(--dsw-radius-sm, 8px);
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.acp-tab [role='tab'] {
  min-width: 0;
  max-width: 192px;
  gap: 5px;
  padding-inline: 10px 28px;
}
.acp-main-title-text {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.acp-tab-dsh {
  flex: none;
  color: var(--dsw-alias-state-business-primary);
  font-size: 11px;
  font-weight: 500;
}
.acp-tab-close {
  position: absolute;
  inset-inline-end: 4px;
  width: 20px;
  height: 20px;
  color: var(--dsw-alias-label-tertiary);
  visibility: hidden;
}
.acp-tab:is([data-selected], :hover, :focus-within) .acp-tab-close { visibility: visible; }
@media (hover: hover) {
  .acp-tab:not([data-selected]):hover, .acp-tab-close:hover, .acp-tab-add:hover {
    color: var(--dsw-alias-label-primary);
    background: var(--dsw-alias-interactive-bg-hover);
  }
}
.acp-tab button:focus-visible, .acp-tab-add:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: -2px;
}
.acp-title-editor { width: 240px; max-width: 100%; }
.acp-header-utilities {
  display: flex;
  align-items: center;
  flex: none;
  margin-inline-start: auto;
  gap: 4px;
}
.acp-tab-add, .acp-header-menu-btn {
  flex: none;
  width: 28px;
  padding: 0;
  color: var(--dsw-alias-label-secondary);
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
    clamp(680px, 64cqw, 880px)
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

.acp-scroll-body::-webkit-scrollbar-track {
  margin: 2px;
}

.acp-main[data-phase='hero'] .acp-scroll-body,
.acp-main[data-phase='loading'] .acp-scroll-body,
.acp-main[data-phase='unavailable'] .acp-scroll-body {
  justify-content: center;
}

.acp-view-area {
  display: flex;
  flex: 1 0 auto;
  flex-direction: column;
  min-height: auto;
  padding: 16px calc(var(--dsh-composer-side-clearance) + 16px) 12px;
}

/* --- Transcript Column (mirrors ChatView, TurnProcess, ChatGroupSeat, ToolRow) --- */
.acp-column {
  position: relative;
  max-width: var(--dsh-chat-content-width);
  width: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
}

.acp-column > :not([hidden]) ~ :not([hidden]) {
  margin-top: var(--acp-flow-gap, 12px);
}

.acp-turn {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.acp-turn + .acp-turn {
  margin-top: 16px;
}

.acp-turn > :not([hidden]) ~ :not([hidden]) {
  margin-top: var(--acp-flow-gap, 4px);
}

.acp-turn > [data-flow-part='response'],
.acp-turn > [data-flow-part='response'] + :not([hidden]):not([data-flow-part='running']):not([data-flow-part='turn-tail']) {
  --acp-flow-gap: 12px;
}

.acp-turn > [data-flow-part='turn-process'],
.acp-turn > [data-flow-part='turn-process'] + :not([hidden]),
.acp-turn > [data-flow-part='turn-tail'] {
  --acp-flow-gap: 16px;
}

.acp-entry {
  min-width: 0;
}

.acp-user-row {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  min-width: 0;
}

.acp-user {
  align-self: flex-end;
  max-width: min(calc(var(--dsh-chat-content-width, 748px) * 0.702), 82%);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.acp-wake-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
  padding: 6px 10px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 20px;
}

.acp-wake-lead {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}

.acp-wake-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  color: var(--dsw-alias-label-secondary);
}

.acp-wake-badge,
.acp-wake-trigger {
  flex: none;
}

.acp-wake-summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-primary);
}

.acp-wake-time {
  flex: none;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}

.acp-assistant {
  min-width: 0;
  overflow-wrap: anywhere;
}

/* --- Settled Turn Process Bar (mirrors TurnProcessNodeView.module.css) --- */
.acp-turn-process {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  width: 100%;
  min-width: 0;
  height: calc(33px + var(--dsh-content-font-delta, 0px));
  padding: 0 0 8px;
  border: none;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  background: none;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: var(--dsh-content-font-size, 14px);
  cursor: pointer;
  text-align: left;
  transition: color 100ms ease;
}

.acp-turn-process:disabled {
  cursor: default;
}

@media (hover: hover) {
  .acp-turn-process:hover:not(:disabled) {
    color: var(--dsw-alias-label-secondary);
  }
}

.acp-turn-process-label {
  min-width: 0;
  overflow: hidden;
  font-size: inherit;
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-turn-duration-num {
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-variant-numeric: tabular-nums;
}

.acp-turn-process-chevron {
  flex: none;
  margin-left: 4px;
  color: inherit;
  transition: transform 100ms ease;
}

.acp-turn-process[data-open] .acp-turn-process-chevron {
  transform: rotate(180deg);
}

.acp-turn-process-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.acp-turn-process-body > [data-flow-part='response'] {
  margin-block: 8px;
}

.acp-turn-process-body > [data-flow-part='user'] {
  margin-block: 12px 8px;
}

/* --- Step Process Group (mirrors ChatGroupSeat.module.css) --- */
.acp-step-group {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.acp-step-header {
  display: flex;
  align-self: flex-start;
  max-width: 100%;
  align-items: center;
  gap: 6px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  text-align: left;
  cursor: pointer;
  transition: color 100ms ease;
}

@media (hover: hover) {
  .acp-step-header:hover {
    color: var(--dsw-alias-label-secondary);
  }
}

.acp-step-leading {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: calc(16px + var(--dsh-content-font-delta, 0px));
  height: calc(16px + var(--dsh-content-font-delta, 0px));
}

.acp-step-icon,
.acp-step-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.acp-step-leading svg {
  width: calc(14px + var(--dsh-content-font-delta, 0px));
  height: calc(14px + var(--dsh-content-font-delta, 0px));
}

.acp-step-header[aria-expanded='true'] {
  padding-bottom: 8px;
}

.acp-step-chevron {
  position: absolute;
  inset: 0;
  opacity: 0;
  transition: opacity 100ms ease;
}

.acp-step-icon {
  transition: opacity 100ms ease;
}

.acp-step-header:focus-visible .acp-step-icon,
.acp-step-header[aria-expanded='true'] .acp-step-icon {
  opacity: 0;
}

.acp-step-header:focus-visible .acp-step-chevron,
.acp-step-header[aria-expanded='true'] .acp-step-chevron {
  opacity: 1;
}

@media (hover: hover) {
  .acp-step-header:hover .acp-step-icon {
    opacity: 0;
  }
  .acp-step-header:hover .acp-step-chevron {
    opacity: 1;
  }
}

.acp-step-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.acp-step-body {
  min-width: 0;
  max-height: min(400px, 50vh);
  overflow-y: auto;
  overscroll-behavior-y: auto;
  scrollbar-gutter: stable;
  overflow-anchor: none;
}

.acp-step-content {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.acp-step-body[data-scroll-up] {
  --acp-fade-top: 24px;
}

.acp-step-body[data-scroll-down] {
  --acp-fade-bottom: 24px;
}

@media (forced-colors: none) {
  .acp-step-body:is([data-scroll-up], [data-scroll-down]) {
    mask-image: linear-gradient(transparent, currentColor var(--acp-fade-top, 0px),
      currentColor calc(100% - var(--acp-fade-bottom, 0px)), transparent);
  }
}

@media (prefers-reduced-motion: reduce) {
  .acp-turn-process,
  .acp-turn-process-chevron,
  .acp-step-header,
  .acp-step-icon,
  .acp-step-chevron {
    transition: none;
  }
}

.acp-reasoning {
  display: flex;
  flex-direction: column;
}

.acp-reasoning[data-expanded] [data-open] [data-disclosure-header] {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--dsw-alias-bg-base);
}

.acp-reasoning-sep {
  flex: none;
  width: 2px;
  height: 2px;
  margin: 0 8px;
  border-radius: 1px;
  background: var(--dsw-alias-label-caption);
}

.acp-reasoning-summary {
  min-width: 0;
  overflow: hidden;
  flex: 1 1 auto;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
  white-space: nowrap;
}

.acp-reasoning-summary-text {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}

.acp-reasoning-summary[data-streaming] {
  mask-image: linear-gradient(to right, black calc(100% - 48px), transparent);
}

.acp-reasoning-summary[data-streaming] .acp-reasoning-summary-text {
  overflow: visible;
  text-overflow: clip;
}

.acp-think-body {
  padding: 4px 0 4px calc(22px + var(--dsh-content-font-delta, 0px));
  min-width: 0;
  overflow-wrap: anywhere;
}

.acp-disclosure-body {
  padding: 6px 0 6px calc(22px + var(--dsh-content-font-delta, 0px));
  display: grid;
  gap: 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 19px;
  overflow-wrap: anywhere;
}

/* --- Native Tool Row inline summary, ExitCodeBadge, and diffTotals (ToolRow.module.css) --- */
.acp-tool-sep {
  flex: none;
  width: 2px;
  height: 2px;
  border-radius: 1px;
  margin: 0 8px;
  background: var(--dsw-alias-label-caption);
}

.acp-tool-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  color: var(--dsw-alias-label-tertiary);
}

.acp-tool-summary-error {
  color: var(--dsw-alias-state-error-primary);
}

.acp-exit-badge {
  flex: none;
  margin-left: 8px;
  gap: 5px;
}

.acp-exit-dot {
  flex: none;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--dsw-alias-state-error-primary);
}

.acp-tool-diffstat {
  flex: none;
  margin-left: 10px;
  font-family: var(--ds-font-family-code, ui-monospace, monospace);
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 2px);
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
  transform: translateY(0.5px);
}

.acp-tool-row[data-expanded] .acp-diff-added {
  color: var(--dsw-alias-state-success-primary);
}

.acp-tool-row[data-expanded] .acp-diff-removed {
  color: var(--dsw-alias-state-error-primary);
}

@media (hover: hover) {
  .acp-tool-row:hover .acp-diff-added {
    color: var(--dsw-alias-state-success-primary);
  }
  .acp-tool-row:hover .acp-diff-removed {
    color: var(--dsw-alias-state-error-primary);
  }
}

.acp-permission-receipt {
  display: inline-block;
  margin-inline-start: 6px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}

.acp-tool-locations {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.acp-tool-location {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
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

.acp-note {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 18px;
  font-style: italic;
  padding: 2px 0;
}

.acp-entry-error {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  color: var(--dsw-alias-state-error-primary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: 19px;
  overflow-wrap: anywhere;
}

.acp-entry-lead-icon {
  display: inline-flex;
  flex: none;
  margin-top: 2px;
}

/* --- Message IconActions & TurnUsagePanel (mirrors MessageIconActions + TurnUsagePanel + stat-dialog) --- */
.acp-turn-tail {
  display: flex;
  align-items: center;
  min-width: 0;
}

.acp-msg-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  height: calc(28px + var(--dsh-content-font-delta, 0px));
}

.acp-msg-time-start {
  padding-right: 12px;
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
}

.acp-msg-time-end {
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  color: inherit;
  white-space: nowrap;
}

.acp-msg-end-info {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  margin-left: 8px;
  color: var(--dsw-alias-label-tertiary);
}

@media (hover: hover) {
  [data-actions-reveal='hover'] .acp-msg-actions {
    opacity: 0;
    transition: opacity 80ms ease;
  }

  [data-actions-reveal='hover']:hover .acp-msg-actions,
  [data-actions-reveal='hover']:focus-within .acp-msg-actions {
    opacity: 1;
  }
}

.acp-msg-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}

@media (hover: hover) {
  .acp-msg-action:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}

.acp-usage-root {
  position: relative;
  display: inline-flex;
  min-width: 0;
}

.acp-usage-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px 8px;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
  font-variant-numeric: tabular-nums;
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
  white-space: nowrap;
  cursor: pointer;
}

@media (hover: hover) {
  .acp-usage-trigger:hover {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}

.acp-usage-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.acp-stat-panel {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 0;
  z-index: 1100;
  box-sizing: border-box;
  width: max-content;
  min-width: min(280px, calc(100vw - 24px));
  max-width: min(440px, calc(100vw - 24px));
  padding: 16px;
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  box-shadow: var(--dsw-elevation-prominent, var(--dsw-elevation-panel));
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
  cursor: default;
}

.acp-stat-title {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 8px;
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}

.acp-stat-title-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.acp-stat-title-value {
  font-variant-numeric: tabular-nums;
}

.acp-stat-rule {
  margin-bottom: 10px;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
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

/* --- Native Running Tail Row (mirrors ChatView .running / RunningStatus) --- */
.acp-running {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  --acp-flow-gap: 12px;
  --dsw-alias-label-shimmer: var(--dsw-alias-label-deep-diving-shimmer);
  color: var(--dsw-alias-label-deep-diving);
  font-size: calc(var(--dsh-content-font-size, 14px) - 2px);
  line-height: calc(22px + var(--dsh-content-font-delta, 0px));
  user-select: none;
}

.acp-running-status {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.acp-running-divider {
  position: absolute;
  top: -4px;
  left: 0;
  right: 0;
  height: 0.5px;
  background: color-mix(in srgb, var(--dsw-alias-border-l1) 75%, var(--dsw-alias-border-l2));
  pointer-events: none;
}

.acp-running-content {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  gap: 6px;
  margin-top: 4px;
  height: calc(28px + var(--dsh-content-font-delta, 0px));
}

.acp-running-whale {
  display: block;
  flex: none;
  width: calc(14px + var(--dsh-content-font-delta, 0px));
  height: calc(14px + var(--dsh-content-font-delta, 0px));
  transform-origin: 50% 80%;
}

@keyframes acp-running-whale-swim {
  0%, 100% { transform: rotate(-12deg) scaleY(0.84); }
  35% { transform: translateY(-1px) rotate(6deg); }
  65% { transform: rotate(14deg) scaleY(0.78); }
}

@media (prefers-reduced-motion: no-preference) and (forced-colors: none) {
  .acp-running-whale {
    animation: acp-running-whale-swim 1.5s ease-in-out infinite;
  }
}

.acp-running-text {
  min-width: 0;
  font-variant-numeric: tabular-nums;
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

.acp-to-bottom-slot {
  position: relative;
  z-index: 8;
  height: 0;
  display: flex;
  justify-content: flex-end;
  padding-right: max(
    calc(var(--dsh-composer-side-clearance) + 16px),
    calc((100% - var(--dsh-chat-content-width)) / 2)
  );
  transform: translateY(-12px);
  pointer-events: none;
}

.acp-to-bottom {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  margin-top: -34px;
  padding: 0;
  border: 0;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l3);
  border-radius: 100px;
  corner-shape: round;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-button-floating-fill, var(--dsw-alias-bg-layer-1));
  box-shadow: var(--dsw-elevation-panel, var(--dsw-elevation-soft));
  cursor: pointer;
  pointer-events: auto;
}

@media (hover: hover) {
  .acp-to-bottom:hover {
    background: var(--dsw-alias-button-floating-hover, var(--dsw-alias-interactive-bg-hover));
  }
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

.acp-takeover-status {
  display: grid;
  flex: 1 1 240px;
  gap: 4px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.acp-takeover-status strong { color: var(--dsw-alias-label-primary); }
.acp-takeover button {
  height: auto;
  min-height: 28px;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}
.acp-unsent {
  box-sizing: border-box;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width);
  max-height: 24vh;
  overflow: auto;
  overscroll-behavior: contain;
  background: var(--dsw-alias-bg-layer-1);
  border-radius: var(--dsw-radius-md);
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  padding: 8px 14px;
}
.acp-unsent summary { cursor: pointer; }
.acp-unsent-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: 12px;
  border-top: 1px solid var(--dsw-alias-border-l2);
  margin-top: 8px;
  padding-top: 8px;
  user-select: text;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* --- Native Hero Stage (mirrors HeroShell.module.css) --- */
.acp-hero {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  padding: 0 24px;
}

.acp-composer-hero-stack {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 12px;
  width: 100%;
  max-width: var(--dsh-composer-card-max-width);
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

.acp-hero-body {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.acp-hero-workspace-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  padding: 0 8px;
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

.acp-hero-profile-static {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 8px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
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
  max-width: 55%;
  align-items: center;
  gap: 4px;
  min-width: 0;
  margin-left: auto;
}

.acp-hero-options > :first-child {
  min-width: 0;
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

.acp-loading-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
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

.acp-handoff[role="dialog"] {
  width: min(680px, 100%);
  max-height: 100%;
}

.acp-handoff .acp-handoff-content {
  overflow-y: auto;
  min-height: 0;
}

.acp-handoff-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}

.acp-handoff-body [role="tab"] {
  padding-inline: 4px;
  height: auto;
  min-height: 28px;
  white-space: normal;
  overflow-wrap: anywhere;
}

.acp-handoff-structure,
.acp-handoff-body textarea {
  display: block;
  box-sizing: border-box;
  width: 100%;
  height: clamp(140px, 40vh, 440px);
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md);
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
  font: inherit;
  resize: none;
  user-select: text;
}

.acp-handoff-meta {
  display: flex;
  align-items: center;
  gap: 4px 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.acp-handoff-meta [role="status"] { margin-inline-start: auto; font-size: 12px; }
.acp-handoff-meta .acp-handoff-toggle {
  color: var(--dsw-alias-state-business-primary);
  padding-inline: 4px;
  white-space: normal;
  height: auto;
  min-height: 28px;
}

@media (max-width: 480px) {
  .acp-handoff-meta { justify-content: space-between; gap: 2px 6px; }
  .acp-handoff-meta [role="status"] { margin-inline-start: 0; }
  .acp-handoff-meta > span:first-child { order: 1; width: 100%; }
  .acp-handoff-body { gap: 8px; }
}

.acp-handoff-structure {
  overflow-y: auto;
  overflow-wrap: anywhere;
  container-type: inline-size;
}

.acp-handoff-structure:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
}

.acp-handoff-overview { font-weight: 600; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 0 8px; margin-bottom: 4px; }
.acp-handoff-overview span { color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 400; }
.acp-handoff-notice, .acp-handoff-heading time {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  white-space: pre-line;
}

.acp-handoff-structure section {
  border-top: 1px solid var(--dsw-alias-border-l2);
  padding-top: 12px;
  margin-top: 12px;
}

.acp-handoff-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 2px 10px;
}

.acp-handoff-heading h3 { font: inherit; font-weight: 600; margin: 0; }
.acp-handoff-row {
  display: grid;
  grid-template-columns: minmax(80px, 20%) minmax(0, 1fr);
  gap: 2px 12px;
  margin-top: 7px;
  white-space: pre-wrap;
}

.acp-handoff-row > span { color: var(--dsw-alias-label-secondary); }
.acp-handoff-row[data-tool] { grid-template-columns: minmax(0, 1fr); }
.acp-handoff-row[data-tool] > div {
  font-family: monospace;
  font-size: 12px;
}
.acp-handoff-row:is([data-role="steer"], [data-role="todo"]) > span {
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.acp-handoff-row[data-role="problem"] > span {
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 75%, var(--dsw-alias-label-primary));
}
@container (max-width: 400px) {
  .acp-handoff-row { grid-template-columns: minmax(0, 1fr); }
}

.acp-handoff-target {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
}

.acp-handoff-review {
  display: grid;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
}
.acp-handoff-review > :last-child { font-size: 12px; }
.acp-handoff-range {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  overflow-wrap: anywhere;
}
.acp-handoff-body:has(.acp-handoff-review) :is(.acp-handoff-structure, textarea) {
  height: clamp(136px, 28vh, 340px);
}

.acp-handoff-path {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  user-select: text;
  color: var(--dsw-alias-label-primary);
}

.acp-handoff-footer {
  flex-wrap: wrap;
}

.acp-handoff-footer button {
  max-width: 100%;
  min-height: 28px;
  height: auto;
  white-space: normal;
  overflow-wrap: anywhere;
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

.acp-hero-launcher-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.acp-hero-launcher-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
`
