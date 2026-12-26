# ACP agent profiles

[简体中文](README.zh.md)

Unifies external [ACP](https://agentclientprotocol.com) agents under two complementary workflows:

1. **One-shot delegation (`ask_acp` tool & `/acp-<profile> <task>`)** with runtime model/effort selection.
2. **Interactive multi-turn ACP sessions** running live inside DSH native sessions (`session-<uuid>`).
   Start from **New ACP Session** and continue inside DSH's native conversation view.

In delegation mode, calls start the child and return at once by default;
the answer arrives later as a completion notice.
Pass `wait: true` when you want the final text in the same call.
You can also delegate directly from the Web composer with a [slash command](#slash-commands) such
as `/acp-codex <task>`.

Interactive conversations write lossless V4-valid structured events straight into the native DSH session log
on the first message, reusing DSH's native layout, tool cards, file previews, search, pinning, and archiving.
The plugin stores only thin binding metadata (`acp_session` v2), manages permissions
and subprocesses in the Activity Hub, and overlays the bottom composer per session
until you click **Let DSH take over** to release ownership in place with zero copy.
If the plugin is disabled, the native history and provenance remain readable in DSH.

DSH already provides an official one-shot ACP subagent backend (`@deepseek-ai/dsh-subagent-acp`).
This bundle keeps that one-shot model and its stdin-EOF-first teardown,
and adds what the official backend deliberately omits: one tool across several vendors,
and runtime model selection through `session/set_config_option` with profile defaults for model and effort.

## Requirements

- At least one ACP agent installed and signed in on the host, for example `npx -y @agentclientprotocol/codex-acp`
  or `npx -y @agentclientprotocol/claude-agent-acp`.

The child agent runs as your user account.
It is not sandboxed by this plugin, and DSH's permission preset does not apply to it.

## Install

For a source checkout, build the shared interaction and dictation libraries first.
The packaged plugin includes the components.

```sh
pnpm --dir ../../packages/dsh-interaction-ui install --frozen-lockfile
pnpm --dir ../../packages/dsh-interaction-ui run build
pnpm --dir ../../packages/dsh-voice-dictation install --frozen-lockfile
pnpm --dir ../../packages/dsh-voice-dictation run build
pnpm install --frozen-lockfile
```

Then add this directory in **Plugins → Add plugin**, or pass it to `plugin_manager` `install_bundle`.
The bundle appears as **ACP agent profiles**.
Disable it in **Plugins** to remove the tool and all providers.

The bundle ships three default profiles in `cordis.patch.yml` (Codex, Claude Code, and Antigravity).
Remove or edit any entry whose CLI is not installed on the machine:

```yaml
profiles:
  - id: codex
    label: Codex
    command: npx
    args: ['-y', '@agentclientprotocol/codex-acp']
    permission: reject
    sessionOptions:
      mode: agent
  - id: claude
    label: Claude Code
    command: npx
    args: ['-y', '@agentclientprotocol/claude-agent-acp']
    permission: reject
    sessionOptions:
      mode: auto
  - id: antigravity
    label: Antigravity
    command: agy
    args: [acp]
    permission: reject
    sessionOptions:
      mode: auto
```

`permission: reject` only answers incoming `session/request_permission` requests
that the child agent sends to this plugin.
It is not a sandbox and does not constrain autonomous session modes such as `mode: auto`
on Claude Code and Antigravity, or Codex's `mode: agent` (which uses Codex's own workspace sandbox):
when an agent allows an action inside its own mode policy without sending a permission request,
`permission: reject` is never invoked.

## Detail-page runtime settings and agent management

Open **Plugins → ACP agent profiles** to manage host settings and ACP agents
without restarting DSH or editing `cordis.patch.yml`.
Changes take effect live without interrupting active turns:

- Toggle interactive multi-turn sessions (`sessions`) on or off live.
- Show or hide the **New ACP session** shortcut when the sidebar is collapsed (`collapsedNewButton`).
- Toggle automatic remote `session/delete` after a successful DSH takeover or archive (`deleteRemoteOnReleaseOrArchive`,
  defaults to `true`; explicit ACP deletion always attempts remote deletion).
- Configure global `mcpServers` (`stdio`, `http`, or `sse` JSON array) forwarded to every external ACP agent;
  per-agent entries override matching names in place.
- Set global idle process hibernation in minutes (`0`–`1440`, where `0` disables hibernation),
  or override idle hibernation per agent (including `0` to keep one agent connected while others hibernate).
- Enable or disable each ACP agent individually with its toggle switch; disabled agents stay saved
  and keep their historical sessions readable while disappearing from `ask_acp`, slash commands, and the Hero launcher.
- Add, edit, restore, or delete ACP agents from built-in pure-data templates (Codex,
  Claude Code, Antigravity, OpenCode) or from scratch using either of two synced formats:
  a **stdio command form** (with lossless boolean/string `sessionOptions` and per-agent `mcpServers`)
  or a **JSON definition editor** (with a launch-command and MCP summary preview before saving,
  and automatic `env` plus MCP `env`/`headers` redaction when copying shareable JSON).
- Adjust per-agent delegation permission (`reject` / `allow`)
  and interactive session permission (`ask` / `allow` / `reject`).
- Reset individual or all host overrides to the `cordis.patch.yml` baseline.

Host overrides and custom agent definitions persist in the `acp_settings` storage domain and are served
over authenticated `GET` / `POST /api/acp-agents/settings`; `cordis.patch.yml` remains supported as the baseline config.

## Configure profiles

Add an id-targeted row to the profile's `cordis.patch.yml`, or edit the bundle row before installing:

```yaml
- id: dsh-acp-agents
  name: '@miorin/dsh-acp-agents'
  config:
    toolName: ask_acp
    profiles:
      - id: codex
        label: Codex
        command: npx
        args: ['-y', '@agentclientprotocol/codex-acp']
        permission: reject
        effort: high
        sessionOptions:
          mode: agent
      - id: claude
        label: Claude Code
        command: npx
        args: ['-y', '@agentclientprotocol/claude-agent-acp']
        permission: reject
        sessionOptions:
          mode: auto
      - id: antigravity
        label: Antigravity
        command: agy
        args: [acp]
        permission: reject
        sessionOptions:
          mode: auto
```

| Field | Meaning |
| --- | --- |
| `id` | Tool enum value, provider suffix, and slash command suffix (`/acp-<id>`); lowercase letters, digits, hyphens. |
| `command`, `args`, `env` | Exact child process launch. `env` is layered over the scrubbed parent environment. |
| `permission` | Answers incoming `session/request_permission` requests in one-shot delegation (`ask_acp` / slash commands). `reject` (default) selects `reject_once`/`reject_always` (falling back to `cancelled`); `allow` selects `allow_once`/`allow_always`. Neither option is a sandbox or constrains autonomous modes. |
| `sessionPermission` | Permission policy for interactive multi-turn ACP sessions: `ask` (default interactive approval cards), `allow`, or `reject`. Auto-policies prefer `*_once` and fall back to `*_always` (or `cancelled` if unmatched). Permission prompts with only `toolCallId` reuse cached `tool_call` context, and `$/cancel_request` cancels pending prompts and questions cleanly with `-32800`. |
| `model`, `effort` | Defaults applied through ACP session options when the agent advertises them. |
| `sessionOptions` | Other ACP config options applied by exact id, accepting non-empty strings or booleans (for example `{ mode: auto, fast: true }`; booleans send `type: 'boolean'`, and top-level `modes` are also supported via `session/set_mode`). An id the agent does not advertise fails startup with the available ids. |
| `mcpServers` | Optional per-profile MCP servers (`stdio`, `http`, or `sse`; `env` and `headers` accept records or `{ name, value }[]`). Merged with global `mcpServers` by `name`, overriding matches in place. Never exposed as an `ask_acp` tool argument. |
| `modelConfigId`, `effortConfigId` | Exact config option ids when automatic discovery by category/id is wrong for a vendor. |
| `timeoutMs` | Optional per-profile cancellation budget in milliseconds; inherits plugin `timeoutMs` when omitted (unlimited by default), or `0` to disable an inherited plugin timeout. |
| `idleTimeoutMs` | Optional per-profile idle hibernation timeout in milliseconds for resumable (`session/load`) interactive sessions (`0`–`2147483647`); `0` disables idle hibernation for that profile while omitting inherits `sessionIdleTimeoutMs`. |
| `teardownMode` | Optional child teardown strategy: `kill` (default EOF-first ladder with `terminate()` escalation) or `detach` (for stdio bridge processes attached to an external daemon: closes `stdin` on idle hibernation, `disconnect`, or `dispose` without escalating to `terminate()`, while forced stop `cancel(id, true)` and delegation timeouts still terminate runaway bridges). |

Plugin-wide fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `toolName` | `ask_acp` | Model-facing tool name. |
| `maxDepth` | `1` | Deepest delegation depth allowed to call the tool or slash commands; `0` disables both. |
| `timeoutMs` | None (unlimited) | Optional default cancellation budget in milliseconds for delegation; omit or set `0` for no time limit. |
| `maxOutputChars` | 100000 | Maximum number of Unicode code points retained from the delegation final answer. |
| `sessions` | `true` | Enable interactive multi-turn ACP session routes and UI panel when `connection` / `layout` services exist. |
| `deleteRemoteOnReleaseOrArchive` | `true` | Call remote `session/delete` after a successful DSH takeover or when DSH archives the session (`workspace/session-archived`); `workspace/session-stop` only disconnects. Explicit ACP delete always attempts remote deletion. |
| `mcpServers` | `[]` | Optional global MCP server definitions (`stdio`, `http`, or `sse`) forwarded to every ACP agent and overridable per profile by `name`. Fails clearly if an agent lacks `mcpCapabilities.http` or `mcpCapabilities.sse`. |
| `defaultCwd` | workspace default | Optional default working directory pre-filled when creating interactive ACP sessions. |
| `sessionTimeoutMs` | `profile.timeoutMs` or none (unlimited) | Optional per-turn prompt cancellation timeout in milliseconds for interactive ACP sessions; omit or set `0` for no time limit (`0` overrides `profile.timeoutMs`). |
| `sessionIdleTimeoutMs` | 15 minutes | Optional idle hibernation timeout in milliseconds for resumable (`session/resume` or `session/load`) interactive sessions; set `0` to disable hibernation. |
| `disposeEofGraceMs` | 6000 | Grace before forced termination. On cancellation, this includes time to answer in-flight permission requests before closing stdin. |
| `disposeGraceMs` | 3000 | Bound for the terminal escalation and the managed-range wait. |

## Use

The parent model calls one tool. By default it returns as soon as the child starts:

```text
ask_acp({
  profile: "codex",
  title: "Review module concurrency",
  model: "gpt-5.4",
  effort: "high",
  prompt: "Review this module for race conditions.",
  cwd: ".",
  additionalDirectories: ["../shared"]
})
```

The optional `additionalDirectories` array forwards extra workspace roots
when the agent advertises `sessionCapabilities.additionalDirectories` (relative paths resolve against `cwd`).
Explicit non-empty entries fail clearly if the agent lacks support;
omitting the argument inherits multi-root workspace directories automatically and skips them silently when unsupported.

The result is `started` plus the child's name, and the child's answer arrives later as a completion notice.
Add `wait: true` to hold the call open and get the final text inline instead.

Give `title` a short description in the user's language (up to 80 characters).
The subagent menu shows it next to the assigned name.
Omitting it keeps the `ACP <profile label>` title.
Open the root session's subagent menu at the top of the conversation.
Below the catalog, expand the ACP card with the matching task title and agent name to see its status,
model, current tool, tool count, and elapsed time.
The clock stops when the task settles. Older records may have only a task title.
You can revisit the latest 32 outcomes for this session, including cancellations, timeouts, and failures.
Running tasks keep updating history when the same plugin entry reloads.
If storage is unavailable and the plugin stays disabled, pending history is available
in memory for 30 seconds from the last task's completion.
DSH exposes these cards for the root session's own delegations.
Its menu opens once a catalog entry or shared task is available.
A first inline call (`wait: true`) or failed launch can therefore return its answer or error in the conversation
before there is a menu to open.

Every delegation appends two constraints to the task: run git and build commands inside the workspace
without requesting an unsandboxed bypass (for example Antigravity's `BypassSandbox`),
and after a denied permission request continue with what remains and finish
with a written report naming the denial and the remaining work.
If the child still ends with empty text after a denied request, the result carries a diagnostic with the denial
and observed tool counts instead of a silent empty completion.

By default there is no execution time limit: runs continue until they settle or are cancelled.
When a positive `timeoutMs` is explicitly configured or passed, it covers startup and the prompt.
The tool starts the clock when called, including time spent waiting for DSH to start the provider.
Direct `acp:<profile>` calls start the clock when the provider is invoked.
Both use the profile timeout or the plugin configuration (`0` disables an inherited timeout).
A tool call can set, extend, shorten, or pass `0` to disable an inherited budget.
If a background prompt times out, the parent notice includes the effective time limit and any partial text.
With `wait: true`, the budget also covers the wait for the child to exit.
If the deadline expires or the caller cancels after the answer arrives,
the tool finishes cleanup and returns the error with the answer attached.
If the plugin cannot confirm that the child processes have exited, the inline call fails
or the background notice reports `error`.
Both include the cleanup diagnostic and any answer already received.

`model` and `effort` take precedence over matching ids in `sessionOptions`.
If `sessionOptions` selects the model, the plugin validates `effort` against that model's advertised levels.
Before sending the prompt, the plugin checks every effective selection against the agent's latest configuration.
If an option disappears or changes, startup reports which selection failed.
`maxDepth` uses the caller's real delegation depth, so a nested subagent only sees the tool when the cap allows it.

### Slash commands

Type `/delegate` or `/acp` at the start of the Web composer to find Codex, Claude Code and Antigravity by default.
Type `/codex` to find **Delegate to Codex**.
The gray `acp-codex` next to it gives the command name.
Select the command, enter the task and press Enter to submit.
You can also type the full line directly.

```text
/acp-codex Review this module for race conditions.
```

Running `/acp-<profile> <task>` starts a background delegation (`delivery: 'parent'`) directly
against `acp:<profile>` without creating a model message or switching the active session agent.
It uses the profile's default `model`, `effort`, and `timeoutMs`, appends the same delegation constraints
as `ask_acp`, and returns a localized UI receipt naming the profile and assigned child agent
while the final answer arrives later as a completion notice.
The run appears in the subagent menu's ACP activity card, using the sanitized first line
of the task (up to 80 characters, falling back to `ACP <label>`) as its title.
The command also injects a model-facing context notice into the current session:
it names the profile, command, assigned child agent, and the delegated task.
The notice does not wake an idle model; it joins the next request, normally the one carrying the completion notice.
Pending context can be discarded if the session is cancelled or disposed before that step.

Menu titles, descriptions, task hints and receipts follow the Web interface language.
Custom profile names stay unchanged.
Search by localized title, but use `/acp-<id>` when typing the whole line.
Unrecognized text may be sent as a chat message.

- **Defaults only.** A leading `--model`, `--effort`, `--wait` or `--cwd` option prevents launch.
  You can mention flags in the task, as in `/acp-codex Explain --wait`.
  Ask the agent to use `ask_acp` for overrides.
- **Retrying.** The Web composer keeps the draft on attachment refusal, invalid options,
  depth limits or startup failures.
  If you get no start confirmation, check activity before delegating again.
- **Access.** The owner can run Web commands.
  The composer shows startup feedback and ACP activity tracks progress.
  Other clients relying solely on the same host's command catalog cannot discover or invoke these Web commands.
  Without the Web entry point, the plugin uses the host catalog and its receipts follow the explicit language setting,
  falling back to English for automatic language selection.
- **Headless and depth limits.** Headless hosts without the `commands` service still mount all providers and `ask_acp`.
  Setting `maxDepth: 0` or configuring no profiles skips command registration,
  and nested sessions check `maxDepth` at invocation time.

### Interactive ACP sessions (native shell panel)

Open **New ACP Session** in the upper left, or press `Cmd+Shift+N` (macOS) / `Ctrl+Shift+N` (Windows
and Linux) on Desktop to open the ACP new-session page and focus its prompt box.
The command is registered as `acp.session.new` and starts unbound on Web (where browsers intercept `Cmd/Ctrl+Shift+N`);
customize or clear it on any device in **Settings → Shortcuts** (`Cmd/Ctrl+/`).
When the left sidebar is collapsed, the top-left **New ACP session** button tooltip displays the active binding.
Select **+** on the tab bar to start a conversation or press `Esc` to return.
Find existing ACP conversations alongside native sessions by workspace or title in the sidebar.
Opening history leaves the agent asleep. Right-click a row or press `Shift+F10` for session actions.
Older conversations without a unique workspace match appear in the ungrouped section.
ACP rows support title search.
Native history search, dragging, pinning, watching and archiving apply to DSH sessions.
Each session opens in a single tab.
Select **×** to close a tab while keeping its conversation, draft and background work.
With a tab focused, use the arrow keys to switch, `Home` or `End` to jump to either end and `Delete` to close it.

Activity hub shows one row per live managed ACP process, including preloaded and idle clients.
The row shows how many approvals need attention.
Review them individually, return to the conversation, or stop the process from its menu.
The row disappears on exit and the sidebar keeps the conversation.

- **Launch on first message**. Choose a workspace and agent profile.
  You can preload the client to configure it before sending.
  Hero remembers your last selected workspace and agent profile,
  and interactive sessions remember each profile's last selected model and reasoning effort
  for subsequent new sessions (permission mode and one-shot delegation defaults stay governed by profile settings).
  The first message records the workspace and starts the conversation using that client if ready.
  With the optional Sent message motion plugin on, the input box moves to that message’s place
  in the chat (later messages sent from ACP’s own composer appear as before).
  Double-click the selected tab to rename the conversation.
- **ACP approval & structured questions**. Interactive sessions advertise `clientCapabilities.elicitation.form`
  so ACP agents can send `elicitation/create` form prompts (for example Antigravity `ask_question`).
  One-shot delegation (`ask_acp` / `/acp-<profile>`) omits the capability and declines incoming elicitations
  to stay non-blocking, and `sessionPermission` never auto-answers questions.
  With Activity hub enabled, select a running session to open it, a pending approval
  to review its command, changes and options, or a pending question to answer choices,
  custom text, numbers or confirmations in place without disturbing the composer draft;
  the source link takes you to the conversation and Escape or an outside click closes without answering.
  Without Activity hub, use the standalone approval or question card above the composer.
  Settled questions are logged as native `ask_user_question` tool events so DSH renders its built-in transcript card.
- **Native transcript primitives, icons & composer**: Renders user bubbles, streaming Markdown,
  collapsible thought summaries, `ReadBlock`, `DiffBlock`, `TerminalBlock`, `CommandText`, `CodeBlock`,
  `FileTypeIcon`, and `JsonTree` cards using DSH's shared `'conversation'`/`'chat'`/`'common'` labels,
  along with a `TextShimmer` tail running indicator, native `Toast` error notifications,
  plan and follow-up queue panels above the composer, per-session drafts preserved across failed sends,
  semantic `PermissionIcon*` mode glyphs, a combined two-level `Model + Reasoning effort` selector
  with model search, a docked context-occupancy ring (`AcpContextMeter`), and live synchronization
  with DSH's General Settings session-detail preferences (`ui-chat` `transcriptView`, `collapseTiming`,
  and `foldedReplies`), busy-Enter submission behavior (`ui-conversation` `busyEnter`), and conversation column width.
- **Voice input**. With DSH speech enabled, use the microphone in a new or existing session.
  If you edit the draft during transcription, choose **Insert** to place the result at the current cursor.
  **Dictation refinement** can polish each insertion automatically or on request with the model you choose.
  After a manual refinement the message box shows the edits in place.
  Click one to switch only those words, use the curved arrow for the whole passage, or press the check button to finish.
  The comparison button beside the microphone brings the edits back and names the model.
  A dot on it marks changes worth checking. After a failure the same button retries.
  Selecting text in the message box also offers refinement, and only the selection is sent.
  You can keep writing around a recognizable passage.
  Editing the passage itself, sending, switching sessions or starting another recording clears the action.
- **Local glossary review**. With **Draft glossary** enabled, check the suggestion count
  in the toolbar and review individual changes or apply a selection together.
  This works for typed and pasted text too, even without a microphone.
- **Mid-turn steering (`_session/steering`)**: When the ACP agent advertises top-level `_meta.steering.supported: true`
  in `initialize` (such as steering-enabled `codex-acp` and `claude-agent-acp`),
  running turns follow DSH's `busyEnter` setting with `Cmd/Ctrl+Enter` switching between queueing and steering,
  offer per-item Steer controls in the queue dock, and steer all queued prompts
  in FIFO order on empty-draft `Cmd/Ctrl+Enter`.
  Requests opt into `idleBehavior: 'promptRequired'` so an idle race falls back cleanly
  to a Host-owned `session/prompt`, while agents without steering capability or turns awaiting approval stay queue-only.
- **Resume, close, delete, and external sessions**.
  Reconnecting prefers `session/resume` when advertised (otherwise falling back to `session/load`
  with duplicate replay suppressed), and graceful non-forced teardown sends a bounded `session/close` when advertised.
  A rejected resume reports an error without falling back to `session/new`. `GET /api/acp-agents/sessions/external`
  and the `acpSessions` companion service expose `listExternalSessions` (`session/list`)
  and `attachExternalSession` (`attach_external`, preferring `session/load` replay or creating an empty session
  on `session/resume`-only agents); there is no standalone plugin UI list because DSH's sidebar owns session lists.
  Authentication RPCs (`authenticate`, `logout`) are intentionally excluded because external CLIs own their login state.
  **Start fresh** keeps the visible history and starts a new context.
- **Turn history**. New turns retain their reported stop reason, tool activity and latest plan across reconnects.
  Companion plugins can read these facts and local truncation flags via `acpSessions.getConversation(id)`.
  A turn can end without a final answer.
  Older entries may lack these fields.
- **Handoff preview**. In an ACP conversation, open **… → Handoff preview** at the top right.
  Choose **Outline** for requests, corrections, replies and open items (up to 2,000 characters),
  **Summary** (default) for tool counts, exit codes and file references as well (6,000 characters),
  or **Details** for progress messages and individual tool reports in recorded order (16,000 characters).
  The preview groups requests, corrections, replies, background wakes and tool results by turn.
  Totals count included turns, tool calls, and issues such as unfinished or failed calls, errors and pending approvals.
  The review also identifies the last included turn and any open plan items in the selection.
  Select **View clipboard text** to inspect the text used by **Copy handoff**.
  Select **View by turn** to return. Check omissions, excerpts and paths before sharing.
  The preview updates while the agent works.
  Each level draws from the same original conversation.
  Use **View ACP original** to check a turn in context.
  If the agent updates the preview during confirmation, check it again and select **I’ve reviewed the update**.
  The read-only preview uses local rules on the current context, skips reasoning and raw tool payloads,
  and never calls a model, sends a message or creates a session.
- **Let DSH take over**. Finish active work and resolve approvals, then select **Let DSH take over…**
  from the session header menu; read-only recovery banners keep the button.
  The confirmation dialog lists any remaining blockers and only offers **Force takeover**
  when you explicitly choose to cancel the current turn and discard pending approvals and queued prompts.
  The normal composer does not show a takeover button.
  Check the original workspace, selected turns and omissions.
  Both the original workspace ID and directory must match.
  If either is missing or has changed, choose **Copy to DSH** to select a destination.
  **Confirm DSH takeover** switches the sidebar entry to DSH permanently.
  The ACP original stays read-only.
  Use **View ACP original** in the native session header to compare the two.
  Drafts and queued messages stay unsent.
  With browser session storage available, reload the same tab to recover these texts for copying.
  Save them elsewhere before closing the tab.
  After an interruption, **Retry takeover** checks the same destination and finishes linking it.
  You can cancel only if the host can verify that no history was saved.
  A partial or conflicting log blocks a retry.
- **Copy to DSH** creates a separate session in the workspace you choose and leaves ACP in charge of the original.
  Use this option to change workspaces.
  Takeover and copy require an end record for every turn in the current context.
  **Branch from this turn** can select history up to any completed turn before the first open turn.
  Select the destination and confirm.
  If workspace linking fails after saving an independent session, open the saved session from the receipt.
- **Imported history**. Each included turn becomes a native turn.
  User and assistant messages keep their roles, and corrections stay in their turn.
  Historical tool calls are paired with results, grouped in Summary.
  Background wakes, approvals and open items are marked as historical context.
  DSH reconstructs steps from selected activity and cannot recover omitted content.
  It waits for your next message and uses its own model, tools and permissions.
  It never replays past tool calls or carries over approvals.
  The destination's context policy and budget determine how much history reaches the next model request.
- **Autonomous wake turns & companion plugin seams**: Supports proactive turns anchored
  by `kind: 'wake'` entries (rendered as a compact autonomous header rather than a user bubble) triggered either
  by an idle long-lived ACP child or by an in-process companion plugin.
  Optional Cordis services exported
  under `@miorin/dsh-acp-agents/companion` expose Host `acpSessions` (read-only queries,
  per-profile in-memory extension notification streams, and controlled wake/autonomous-turn bridges)
  and Client `acpActiveSession` (reactive stage focus snapshot across panel mount/unmount, conversation switches,
  and Hero profile/workspace picks).

## Limits

- **Delegation vs. interactive sessions.** `ask_acp` and `/acp-<profile>` remain one-shot delegations
  whose final assistant text returns to the parent model and that decline `elicitation/create` prompts without blocking;
  multi-turn follow-ups, rich tool diffs/terminals, human permission approval (`sessionPermission: ask`),
  and interactive structured questions live in the interactive **ACP** panel.
- **No human approval.** `permission: reject` only answers incoming `session/request_permission` requests
  and can block tasks that ask the client for approval; `permission: allow` grants every incoming request.
  Neither is a sandbox, and `permission: reject` does not constrain autonomous session modes (such as `mode: auto`
  or Codex's `mode: agent`) when the child acts without requesting permission.
  A denied request followed by empty text now leaves a denial diagnostic on the result.
- **No global model picker.** Profiles and their models appear in this tool, not in DSH's model selector.
  ACP agents are not LLM routes.
- **Background by default.** Cancelling the tool call during startup stops the launch.
  After publication the child runs independently of the caller under the parent session's lifecycle.
  DSH delivers the completion notice after the plugin checks process cleanup.
- **Vendor-specific options.** Model and effort selection works only when the agent exposes ACP config options.
  Otherwise pin them in the vendor's own command, args, environment, or config file.
- **Cost is not tracked by DSH.** The parent session does not meter the child's usage;
  the child's subscription or API key pays for it.

[Project documentation](docs/README.md)
