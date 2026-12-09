# Changelog

## [Unreleased]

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
