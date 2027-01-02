# Changelog

## 0.2.15 — 2027-01-02

- Extract the host-neutral ACP v1 protocol core and Node.js subprocess runtime into `@miorin/acp-client` (`0.1.1`),
  and split client bundles into on-demand settings, interactions, tool-row, and non-baseline locale chunks (`de`,
  `es`, `fr`, `ja`, `pt`, `ru`).
- Upgrade `@miorin/dsh-plugin-knobs-ui` to `0.1.6` for tracked storage attachment and serialized write queues,
  replay pre-storage runtime settings patches in order, bound `agent/pre-step` hydration waits,
  and require `session/wake_end` (with a 60s quiet fallback) before closing explicit autonomous wake turns.
- Restore modal interaction framing, standalone composer failure recovery controls (`Retry`, `Minimize`, `Stop`),
  live locale reactivity across active UI slots and lazy chunks, recommended single-select option preselection,
  and profile editor draft/preset synchronization; exclude test-mirror `lib/client/**` files from published artifacts.
- Clarify in global and per-agent MCP settings hints across all 8 locales
  that external CLIs still load their own MCP configurations (not shown in DSH) and repeating them
  over ACP can mount duplicate instances.
- Route active ACP submissions through native `SessionInputShell.submit()` for editor freeze, command adjudication,
  reference/quote expansion, and suffix-preserving draft clearing with a single native `InputBar` error `Toast`.
- Stay compatible with `dsh-composer-queue-indicator` by keeping the primary button `aria-label` fixed
  on modifier hold, setting `aria-busy="false"` only on steerable plain drafts,
  and resolving `Cmd/Ctrl+Click` directly when steering is supported.
- Fall back seamlessly from `enqueue` to `session/prompt` on normal `end_turn` idle races (empty queue
  and no pending interaction, conflict, cancel, archive, or handoff) without writing `queued_prompts`;
  abnormal stop reasons, non-empty queues, and recipient changes still reject with `409` (`queue-changed`).
- Align the running primary action with native `InputBar` (single primary blue button posture,
  Stop alongside the native circular arc spinner only while a follow-up submission is in flight,
  optimistic `data-submission-echo` rows while enqueuing, and flicker-free SSE `awaitingDetail` locking).
- Align `AcpQueueDock` with native `QueueDock` (headerless single item with leading queue icon,
  2+ default-collapsed count header kept open while editing/recovering/`review`/`blocked`,
  `FileTypeIcon` attachment chips, `conversation.user.text` rendering, `[Edit, Remove, Send/Steer]`
  and `[Save, Cancel]` button order, and visible disabled steer buttons with localized tooltips)
  and add `steerUnsupported` and `steerBlockedInteraction` across all 8 locales.
- Map ACP tool dialects (`update_steps`, `TodoWrite`, `update_plan`, `apply_patch`, `run_code`, `web_search`,
  `glob`, `skill`, `subagent`, `exit_plan_mode`, and PascalCase/multi-dialect file, edit,
  and command inputs) onto native DSH tool cards, fix `read` `totalLines` for non-1 offsets,
  and emit `todo/write` after `tool/call`.
- Register a dedicated `tool.call.toolview` (`key: 'acp_tool'`) renderer covering all 10 standard ACP `ToolKind`s
  across 8 locales, denoising `update_focus`, prettifying MCP tool labels, opening `locations` links,
  and rendering `meta.diffs` plus unwrapped input/output payloads.
- Save and apply per-agent model presets with the optional Model presets plugin.
- Pause sending when the agent rejects or changes a model or reasoning effort.
  Keep drafts, attachments, and queued follow-ups available for retry.

## 0.2.12 — 2026-12-30

- Run the standalone Web checks with all four companion plugins built for DSH 0.4.1.
  This release includes the changes tagged as `0.2.11`, which did not reach npm.

## 0.2.11 — 2026-12-30

- Keep the native helper installation script disabled for the current subprocess package.
  This release includes the changes tagged as `0.2.10`, which did not reach npm.

## 0.2.10 — 2026-12-30

- Use the native mode list on the home screen and remove obsolete companion APIs for injecting turns
  and forwarding extensions.

## 0.2.9 — 2026-12-29

This release includes the changes tagged as `0.2.8`.
The earlier tag did not reach npm.

- Launch `npm`, `npx`, and standard npm `.cmd` launchers directly on Windows.
  Preserve argument boundaries and stop startup if cancellation arrives during command lookup.
- Keep empty, multiline, and whitespace-sensitive arguments intact when editing other profile settings.
- Choose a supported fallback when an agent lacks the preset mode and report the change in chat and `ask_acp`.
  Explicit `sessionOptions.mode` values remain mandatory.
- Verify npm launchers, ACP negotiation, cancellation, and process cleanup on Windows and Linux in CI.

## 0.2.7 — 2026-12-29

- Repaint the turning page in the promo score scene.
- Expose switch control in atlas settings.
- Tighten the promo film to 105 seconds with plain feature cards.
- Choose the default acp agent globally or per workspace.
- Keep preset choices local to the new session picker.
- Restore the last dsh preset and acp agent when switching tabs.
- Separate dsh presets and acp agents into tabs in the new session picker.
- Gate acp releases on both disposable browser regressions.
- Add promo film source and render pipeline.
- Verify acp closing notes, archive undo and takeover in disposable web profiles.
- Reopen the local acp session on archive undo to preserve turn order.
- Route card sends when the acp conversation controller mounts.
- Persist acp follow-ups and drain them from the host.
- Expose the selected acp recipient for new session drafts.
- Commit acp handoffs before switching ownership and deleting remote sessions.
- Preserve acp sessions on archive and restrict deletion to confirmed handoff.
- Highlight remote deletion in the acp handoff dialog.
- Reuse portal, keyboard, and style helpers from dsh-client-micro-ui.
- Wrap question hover styles and drop local corner-shape test.
- Independent ask_acp toggle disabled by default.

## 0.2.6 — 2026-12-28

- Add **Ask** for one-shot delegation.
  The parent agent can review each permission request and reject it or grant it once through `answer_acp_permission`.
  With **Ask**, `ask_acp` runs in the background even with `wait: true`.
  Interactive sessions still send permission requests to you.
- Remove the `/acp-<profile>` shortcuts. Ask the agent to delegate with `ask_acp`,
  or choose an ACP agent on the New Session page for an interactive conversation.
- Explain in Atlas that delegated agents run under your account outside the DSH sandbox.
- Refuse an image above 22 MB before reading it, with a localized message and the draft kept,
  instead of letting the Host answer `the action is malformed`.
- Fix the Session Panel **Environment** Git
  and change-request status stream reporting `Status updates stopped` / `状态已停止更新` (`session/writer-held`)
  on ACP-owned native sessions: mount an ACP-owned `AgentHandle` via `ctx.agents.create` / `ctx.agents.resume` (bound
  to `ctx[Symbol.for('cordis.root')]` so plugin unload settles open turns before disposing the handle,
  omitting `agentPreset` to keep `agentPresetSelectable` open) so Typert `session`/`agent` lookups (`forgePanel`,
  `worktreeUi`, `@` file references, native rename) resolve the live `Agent`,
  and dispose that handle right before `sessionController.resolveAgent` on **Let DSH take over**
  so DSH resumes a fresh `ReactLoopAgent` at `lastTurn === N`.
- Show the reset buttons of single settings as icons with a tooltip, and stop squeezing their text
  and **Reset overrides** into a square button.

## 0.2.5 — 2026-12-26

- Support the DSH 0.4.0 release line.
- Fuse interactive ACP sessions directly into DSH's native UI without modifying DSH core:
  shadow `conversation.hero.agentPreset` (`priority: -1`) with grouped **DSH presets** / **ACP agents**,
  expose preload and close-client controls via `conversation.hero.options`, and inherit the blank session's workspace
  and effective `cwd` (including worktree checkouts) on Turn 1—adopting agentless blank sessions
  in place, and creating a fresh ACP-owned native V4 `Session` with seamless navigation
  when a live native `Agent` already owns the blank session so the `0`-turn blank stays clean
  and **Let DSH take over** starts a fresh native `Agent` at `lastTurn === N` with no duplicate `turn: 1`.
- Embed ACP controls straight into DSH's native `InputBar` and Lexical `DraftEditor`
  via `conversation.input.*` and a portaled rightmost `[data-acp-primary]` Send/Queue/Steer/Stop button,
  add IME/trigger/claimed-slash-safe `Enter` and `Cmd/Ctrl+Enter` capture on `conversation.hero.frame`,
  wrap `ctx.conversation.{sendSession,send,cancel}` cleanly on active ACP sessions,
  sync read-only locks with `conversation.blocks`, and support multimodal image and file attachments gated
  by `promptCapabilities` (with native V4 image admission).
- Reuse native `TodoPanel` (removing `AcpPlanDock`), always use native `ContextMeter` (retiring `AcpContextMeter`
  and splitting cumulative multi-step `PromptResponse.usage` across `assistant/attempt` and `assistant/message`
  against `usage_update.used`—including startup/trailing updates—while persisting `releasedPressureTokens`
  and preserving single-window `contextPressure` occupancy across **Let DSH take over**
  until the first native turn settles), dock queue/reopen/read-only banners in `conversation.input.dock`,
  dock `Toast` and Activity Hub notices in `conversation.composer.dock`, and limit `conversation.composer` takeover
  to non-hub pending approvals (using native `conversation.approval.card` for standard 2/4-option requests
  with `dshCallId`, falling back to `AcpApprovalDock`) and unminimized `AcpQuestionDock` prompts.
- Retire the standalone `acp-sessions` panel, `sidebar.panellist` launcher, collapsed-sidebar quick button,
  `collapsedNewButton` setting (tolerating legacy saved records on load), `acp.session.new` (`Mod+Shift+N`) shortcut,
  `hero-page.tsx`, `collapsed-new-session.tsx`, `composer-draft.ts`, and `docs/hero-native-reuse-constraint.md`.
- Remove the trailing status dot (`StateDot`) from the top-bar `ACP · <profile>` session header badge
  to match native `AgentPresetLabel`; directory and runtime state remain in its hover tooltip.
- Add `dshPresetsGroup`, `acpAgentsGroup`, `imageUnsupported`, and `questionReopen` across all eight locales
  and remove retired `session.navNewSession` and `settings.collapsedNew*` keys.
- Advertise `clientCapabilities.session.configOptions.boolean: {}` during `initialize`
  and parse `agentCapabilities.promptCapabilities`; emit `$/cancel_request` and remove pending entries
  when outbound RPCs time out or abort; always pass explicit `mcpServers` (`[]` when empty) on `session/resume`;
  and decline or cancel inbound `elicitation/create` and `session/request_permission` requests arriving
  before session startup completes instead of returning `-32601`.
- Unblock **Let DSH take over** and session deletion from synchronous cold-spawn `session/delete` subprocess waits:
  reuse the live idle connection when online, recycle hibernated or force-stopped remote sessions asynchronously
  in the background (drained on shutdown), and require explicit `canDeleteSession === true`
  before attempting remote deletion.
- Decline `elicitation/create` forms with unknown property types
  or unsupported non-choice arrays (`empty-confirm` applies only when `properties` is empty),
  reject malformed property schemas with `-32602`, and persist interactive `""` reasoning-effort preferences
  when advertised by the agent (such as `"Provider default"`).
- Defer V4 `acp_tool` card advertisement on empty `pending` `tool_call` frames until `tool_call_update`,
  `elicitation/create`, or turn settlement provides arguments (honoring SDK `1.4.0` `ToolCall.name`
  and binding pending question calls directly to `ask_user_question` without duplicate cards), and project `resource`,
  `resource_link`, `image`, and `audio` `ContentBlock`s into readable text across one-shot delegations,
  tool outputs, and interactive sessions.
- Add optional `acpSessions.isAcpOwned(id)` on `@miorin/dsh-acp-agents/companion`,
  unify all eight settings locales into `locale/*.json`, split detail-page settings
  and their translations into an on-demand `client.settings.js` chunk (`require.async`),
  and minify bundled client CSS and JS to cut startup `client.js` size by more than half.
- Close remaining ACP v1 protocol details: reuse cached `tool_call` context
  on minimal `session/request_permission` requests and fall back from `*_once` to `*_always`
  in interactive auto-policies; map all five ACP `StopReason` values (`end_turn`,
  `cancelled`, `max_tokens`, `refusal`, `max_turn_requests`) to native V4 `turn/end` reasons
  and pause automatic queued follow-ups on non-normal endings; handle inbound `$/cancel_request`
  with JSON-RPC `-32800` (including pre-microtask races) to withdraw pending approvals and questions;
  and honor `session_info_update` `title: null` resets (for unpinned titles) and ISO 8601 `updatedAt` timestamps.
- Support stable ACP v1 session lifecycle: prefer `session/resume`
  on interactive reconnect (supporting resume-only agents), send bounded `session/close` on graceful teardown,
  support `session/delete` with `deleteRemoteOnReleaseOrArchive` (default `true`, deleting remote sessions
  after successful DSH takeover or `workspace/session-archived` while `workspace/session-stop` only disconnects;
  explicit ACP delete always attempts remote deletion), and expose `session/list` plus external session attachment
  via `GET /api/acp-agents/sessions/external` and `acpSessions`.
- Forward multi-root workspace `additionalDirectories` (automatically from workspace environments
  and explicitly on `ask_acp`) and support two-level global plus per-agent `mcpServers` (`stdio`, `http`,
  `sse`) with `mcpCapabilities` validation, detail-page UI controls, staged Hero invalidation on global MCP edits,
  and `env`/`headers` redaction in shareable JSON.
- Support boolean `sessionOptions` (sending `type: "boolean"` on `session/set_config_option`)
  with lossless form/JSON round-tripping, and negotiate/switch top-level `modes` (`SessionModeState`)
  via `session/set_mode`.
- Support interactive ACP form elicitation (`elicitation/create`) by advertising `clientCapabilities.elicitation.form`,
  decoding and validating structured questions with companion custom-answer fields,
  logging answers as native `ask_user_question` transcript cards, and providing standalone
  and Activity Hub review UIs (omitted and declined in one-shot delegation).
- Keep the model menu's search field inside the menu, removing a needless horizontal scrollbar and its clipped border,
  and stop long search text from running under the clear button.
- Apply the model menu's intended width of 240 to 400 pixels, which the host menu style used to override.
- Show **Force takeover** and **Delete session** in the danger color again, and tint the reject button red on hover;
  the host button style used to override both.

## 0.2.4 — 2026-12-22

- Register the `acp.session.new` shortcut for opening the ACP new-session Hero page and focusing its composer:
  defaults to `Mod+Shift+N` (`Cmd+Shift+N` on macOS, `Ctrl+Shift+N` on Windows/Linux) on Desktop,
  stays unbound by default on Web (avoiding browser Incognito/window chords),
  falls back to an unbound registration if another plugin already owns `Mod+Shift+N`,
  and reflects live binding changes in the collapsed-sidebar **New ACP session** button tooltip and `aria-keyshortcuts`.
- Guard **Let DSH take over** with a shared Host/Client precondition policy:
  a direct handoff is accepted only when no turn is running or starting, the turn is not cancelling,
  no permission request is pending, no follow-up is queued, and no other action is in flight.
  Unsafe handoffs are rejected by the Host unless the request explicitly sets `force: true`.
- Move the normal ACP composer's takeover button into the session header menu and show a confirmation dialog shared
  by the header menu, activity-hub menu, and read-only recovery banners.
  The dialog lists blockers by localized reason and offers a separate danger action for forced takeover.
- Localize the new takeover confirmation, blocker reasons, and forced-handoff copy in all eight locales.
- Adopt continuous dictation merging and left-side refine controls via `@miorin/dsh-voice-dictation@0.2.1`,
  native context menus, rail slot, and Atlas metadata.
- Shorten the plugin detail page and unify formal address and host terminology across all eight locales.

## 0.2.3 — 2026-12-21

- Carry the first message from the new-session page to its place in the chat
  when the optional Sent message motion plugin is on.
  Sending works the same without it.
- Compare dictation refinements over the message box itself, and switch single edits or the whole passage there.
  Refine selected text in new and existing sessions without a dictation.
- Hide the collapsed-sidebar **New ACP session** shortcut in Web/mobile drawers,
  matching DSH's Desktop-only native New Session control there.
- Run interactive ACP sessions directly inside live DSH native v4 `Session`s (`session-<uuid>`):
  - Create and attach the native `Session` immediately on the first message via `sessionData.create`,
    `sessions.prepare`/`enter`/`announce`, and `workspace.attachSession`.
  - Stream reasoning and assistant text live over `agent/assistant-stream`,
    emit strictly V4-valid tool lifecycles mapped to native Read/Diff/Terminal cards (batching overlapping tool results
    and mid-batch steers until open step calls drain so DeepSeek Messages serialization succeeds after release),
    and record `todo/write`, `acpSteer`, `acpWake`, and `session/title` directly in the native log.
  - Replace the dedicated ACP chat panel and `acp_session` v1 transcript copy
    with thin v2 binding metadata plus per-session `conversation.composer`, header menu/provenance badge,
    and wake banner slots, and rename the top-left `sidebar.panellist` launcher to **New ACP Session** (localized
    across all eight languages).
  - Align `AcpHeroPage` geometry, 40 px transparent drag header, left-grouped workspace + agent chips,
    column-width sync (`dsh.conversation.contentWidth`), narrow-drawer vertical centering,
    and bottom-left preload chip with DSH's native blank-session Hero,
    backed by automated upstream DSH CSS/contract parity tests (`test/hero-style-parity.test.mts`)
    and a live headless-Chrome A/B geometry fixture (`fixtures/check-hero-parity.mts`).
  - Hand ownership back to DSH in place with zero copy via `action: 'release'` (`agent/pre-step` guard opens
    and `sessionController.resolveAgent` mounts the native composer with zero LLM calls).
  - Retire Route 1 batch handoff (`/transfer`, `native-handoff.ts`, `session-handoff.ts`,
    `dsh-session-list` sidebar merging, and `LICENSE.dsh-session-list`).
- Show a native icon, localized action title, stable command name and short description for each Web profile.
  Search by title or command name in all eight languages.
  Keep `/acp-<id> <task>` and restore saved command drafts.
  Web commands now use the owner-only composer integration.
  Hosts without this integration retain the command catalog.
- Reject unsupported leading `--model`, `--effort`, `--wait` and `--cwd` options before starting an ACP task.
  Keep failed drafts in the Web composer and include the retry command in standalone host error receipts.
- Localize the composer's mode (permission) chip and menu for known ACP mode values in all eight languages,
  reusing DSH's permission wording where it applies; unknown modes keep the agent's own name.
  `agent-full-access` now shows the full-access glyph.

## 0.2.2 — 2026-12-19

- Add a setting to choose whether the ACP sidebar session list expands by default.
- Repin DSH type dependencies for `0.3.0-rc.4`.

## 0.2.1 — 2026-12-15

- Show ACP activity in the native session panel on DSH 0.3.0.

- Add per-profile keep-alive and teardown policies: `profile.idleTimeoutMs` (`0` disables idle hibernation for that
  profile while sibling profiles continue inheriting `sessionIdleTimeoutMs`), `profile.teardownMode` (`'kill' | 'detach'`,
closing `stdin` without calling `child.terminate()` on normal hibernation,
`disconnect`, and `dispose`, while preserving forced termination on `cancel(id, true)`
and delegation timeouts), plus per-profile idle hibernation minutes overrides in `acp_settings`
and the detail-page settings panel (`plugins.bundle.config`).
- Add backward-compatible autonomous wake turns (`kind: 'wake'` in `acp_session` `version: 1`) driven either
  by in-process companion plugins (`triggerWakePrompt` / `beginAutonomousTurn`) or unsolicited output pushed
  by an idle connected ACP child (`source: 'acp:autonomous'`), rendered with a compact `WakeTurnHeader`
  across all 8 locales instead of a user bubble while preserving permissions, stop/cancel,
  and `AcpQueueDock` auto-flush.
- Add read-only in-memory per-profile pass-through for non-`session/update` JSON-RPC notifications and unhandled
  or `_meta`-carrying `session/update` frames with observer error isolation and zero transcript persistence.
- Publish vendor-neutral Host/Client companion service contracts under `@miorin/dsh-acp-agents/companion`
  (with emitted TypeScript declarations via `tsconfig.types.json`)
  and register optional Cordis services `acpSessions` (Host) and `acpActiveSession` (Client) scoped to plugin lifecycle.
- Harden interactive session turn concurrency and settlement: re-verify busy/autonomous turn state
  after `ensureLiveRuntime` in `prompt` and `config`, allow already-running companion autonomous turns to push updates
  and settle cleanly if `sessions` is disabled mid-turn, immediately hibernate resumable runtimes once settled,
  and ensure `stopRuntime` chains disposal of newly woken runtimes even while a prior teardown is still draining.

## 0.2.0 — 2026-12-10

- Add a graphical detail-page runtime settings panel (`plugins.bundle.config`) built with `@miorin/dsh-plugin-knobs-ui`,
  backed by the `acp_settings` storage domain and authenticated `GET` / `POST /api/acp-agents/settings` routes
  for live toggles (`sessions`, `collapsedNewButton`, idle hibernation minutes,
  and per-profile `permission` / `sessionPermission`) without restarting the Host or killing active ACP runs;
  freeze `dsh-0.2.2` in maintenance-only mode.
- Unify one-shot delegation (`src/lib/acp.ts`) onto `AcpSessionProcess` and shared `spawnAcpChild`
  to remove duplicated ACP handshake, JSON-RPC, permission, and teardown state machines.
- Adopt shared `@miorin/dsh-voice-dictation` and `@miorin/dsh-sidebar-anchors` build-time packages for voice dictation,
  collapsed-sidebar anchor coordination, and sidebar footer height measurement.
- Add a global top-left **New ACP session** button (`shell.overlay`, `id: 'acp-sessions-collapsed-new'`)
  when the left sidebar is collapsed, pairing DSH's native New Chat glyph with a bottom-right Agent Preset badge
  across macOS Desktop / narrow drawers, Windows custom titlebars, and the 56 px Web rail.
- Extract shared ACP v1 transport, option parsing, usage parsing, and EOF-first process teardown
  into `src/lib/acp-core.ts` shared across delegation (`ask_acp`, `/acp-<profile>`) and interactive sessions.
- Add long-lived interactive multi-turn ACP sessions (`src/lib/acp-session.ts`, `session-manager.ts`,
  `session-routes.ts`) with Server-Sent Events (`/api/acp-agents/sessions/events`), `?sinceRevision=N` `204` checks,
  and persistent transcripts in `acp_session`.
- Integrate interactive ACP sessions into DSH's native UI surface (`sidebar.panellist`,
  `main` panel `acp-sessions`, and `sidebar.footer.action`) with a single-column `ConversationRoot`-style layout,
  native Hero copy and `workspace.picker` path selection via DSH's `'conversation'`/`'common'` locales,
  breadcrumb + `InlineEditor` header rename, docked approval and plan panels above the composer,
  `Toast` error banners, `TextShimmer` running status, and native `ReadBlock`, `DiffBlock`,
  `TerminalBlock`, `CommandText`, `CodeBlock`, `FileTypeIcon`, `JsonTree`, `DisclosureRow`, `MarkdownText`,
  and `UserMessageBubble` primitives across all 8 locales without occupying the right sidebar.
- Support `session/load` context resume on restart (suppressing duplicate history replay notifications
  and falling back to `session/new`), plus an explicit **Start fresh** option and per-conversation draft preservation.
- Add optional config fields `profile.sessionPermission` (`'ask' | 'allow' | 'reject'`),
  `sessions`, `defaultCwd`, and `sessionTimeoutMs`.

## 0.1.2

- Add `sessionOptions`, an id-keyed map of ACP session config options applied after model and effort.
- Ship `mode: auto` for the Claude Code and Antigravity profiles and `mode: agent` for Codex,
  so each agent decides inside its own policy instead of stopping at this plugin's fixed answer.

## 0.1.1

- Delegate in the background by default: the tool returns `started` and the child's name,
  and the answer arrives as a completion notice; `wait: true` keeps the inline answer.
- Replace `rootOnly` with `maxDepth`, which reads the caller's real delegation depth; `0` removes the tool.
- Tear the child down stdin-EOF-first with `disposeEofGraceMs` and `disposeGraceMs`,
  then wait for the managed process range.
- Stop sending `session/cancel` when no prompt was ever sent, and settle a cancelled run
  without waiting for the child to exit.

## 0.1.0

- Add the `ask_acp` tool with one provider per configured ACP profile.
- Apply `model` and `effort` through ACP `session/set_config_option`.
- Support fixed `reject`/`allow` permission policies, cancellation, output caps, and safe diagnostics.
- Ship a default OpenCode profile and unit coverage for config, ACP client, and host wiring.
