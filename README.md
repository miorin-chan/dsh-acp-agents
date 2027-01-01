# ACP agent profiles

[简体中文](README.zh.md)

Unifies external [ACP](https://agentclientprotocol.com) agents under two complementary workflows:

1. **One-shot delegation (`ask_acp` tool)** with runtime model/effort selection.
2. **Interactive multi-turn ACP sessions** running live inside DSH native sessions (`session-<uuid>`).
   Pick an agent under **ACP agents** right inside DSH's native **New Session** Hero
   and continue inside the native conversation view.

In delegation mode, calls start the child and return at once by default;
the answer arrives later as a completion notice.
With a fixed permission policy, pass `wait: true` to receive the final text in the same call.

Interactive conversations launch directly from DSH's native **New Session** Hero,
inheriting the blank session's workspace and effective working directory (including Git Worktree checkouts).
Agentless blank sessions are adopted in place; when a live native `Agent` already owns the blank session,
the plugin creates a new ACP-owned native V4 `Session` and switches seamlessly so the `0`-turn blank session stays clean
and **Let DSH take over** starts a fresh native `Agent` at `lastTurn === N` without duplicate turns.
They write lossless V4-valid structured events and reuse DSH's native **New Session** Hero, Lexical `InputBar`,
`TodoPanel`, `ContextMeter`, tool cards, file previews, search, pinning, and archiving.
The plugin stores session bindings, profile preferences and queued follow-ups separately in `acp_session` v2,
manages permissions and subprocesses in the Activity Hub, and embeds controls inside the native composer.
Confirm **Let DSH take over** to continue in DSH without moving or copying your history.
If the plugin is disabled, the native history and provenance remain readable in DSH.

DSH already provides an official one-shot ACP subagent backend (`@deepseek-ai/dsh-subagent-acp`).
This bundle keeps that one-shot model and its stdin-EOF-first teardown,
and adds what the official backend deliberately omits: one tool across several vendors,
and runtime model selection through `session/set_config_option` with profile defaults for model and effort.

## Requirements

- At least one ACP agent installed and signed in on the host, for example `npx -y @agentclientprotocol/codex-acp`
  or `npx -y @agentclientprotocol/claude-agent-acp`.
- For the npm presets, make Node.js and npm available on the host's `PATH`.
  The current Claude adapter requires Node.js 22 or newer.

On Windows, keep `npx` or `npm` as the command.
The plugin launches the installed npm CLI through `node.exe`.
For custom profiles it also recognizes standard npm `.cmd` launchers for Node scripts and native executables,
including explicit paths to local `node_modules/.bin` launchers.
Each argument is passed separately.
For other batch wrappers, specify the executable directly or use `node.exe` with the script path as the first argument.
Use the JSON editor for empty or multiline arguments.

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
    presetMode: agent
  - id: claude
    label: Claude Code
    command: npx
    args: ['-y', '@agentclientprotocol/claude-agent-acp']
    permission: reject
    presetMode: auto
  - id: antigravity
    label: Antigravity
    command: agy
    args: [acp]
    permission: reject
    presetMode: auto
```

For new sessions, Codex prefers `agent`, then `workspace-write`, then `read-only`.
Claude Code and Antigravity prefer `auto`, then `default`.
The plugin uses only advertised choices and reports any fallback in the conversation or `ask_acp` result.
If no listed choice is available, startup stops before the first prompt.
An explicit `sessionOptions.mode` always takes precedence and must be supported, including in previously saved profiles.
To adopt the preset behavior in an existing profile, replace that entry with the corresponding top-level `presetMode`.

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

- Set **New session mode** (**DSH preset** / **ACP agent** / **Last used**, default **DSH preset**)
  and **Default agent** for new blank sessions.
- Toggle interactive multi-turn sessions (`sessions`, on by default)
  and the one-shot `ask_acp` delegation tool (`delegation`, off by default; turning it off hides the tool
  without interrupting running tasks or pending approvals) live.
- Configure extra global `mcpServers` (`stdio`, `http`, or `sse` JSON array) forwarded
  over ACP to every external agent; per-agent entries override matching names in place.
  MCP servers already configured in each CLI still load on their own and are not shown here; avoid repeating them,
  or some agents (such as `agy acp`) will mount duplicate instances.
- Set global idle process hibernation in minutes (`0`–`1440`, where `0` disables hibernation),
  or override idle hibernation per agent (including `0` to keep one agent connected while others hibernate).
- Toggle **Auto-load client on select** (`autoLoad`, off by default) per agent so selecting that agent
  on the New Session Hero automatically preloads its ACP client (with one-click reset when overriding the baseline).
- Enable or disable each ACP agent individually with its toggle switch; disabled agents stay saved
  and keep their historical sessions readable while disappearing from `ask_acp` and the Hero launcher.
- Add, edit, restore, or delete ACP agent definitions from built-in pure-data templates (Codex,
  Claude Code, Antigravity, OpenCode) or from scratch using either of two synced formats:
  a **stdio command form** (with lossless boolean/string `sessionOptions` and per-agent `mcpServers`)
  or a **JSON definition editor** (with a launch-command and MCP summary preview before saving,
  and automatic `env` plus MCP `env`/`headers` redaction when copying shareable JSON).
- Set delegation and interactive permissions separately.
  Both offer **Reject / Ask / Allow**.
  **Ask** sends delegation requests to the parent agent and interactive requests to you.
- Reset individual or all host overrides to the `cordis.patch.yml` baseline.

Host overrides and custom agent definitions persist in the `acp_settings` storage domain and are served
over authenticated `GET` / `POST /api/acp-agents/settings`; `cordis.patch.yml` remains supported as the baseline config.

When upgrading, remove `deleteRemoteOnReleaseOrArchive` from `cordis.patch.yml` if you set it manually.
The plugin rejects that key in the configuration and ignores it in saved settings, keeping other valid overrides.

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
        presetMode: agent
      - id: claude
        label: Claude Code
        command: npx
        args: ['-y', '@agentclientprotocol/claude-agent-acp']
        permission: reject
        presetMode: auto
      - id: antigravity
        label: Antigravity
        command: agy
        args: [acp]
        permission: reject
        presetMode: auto
```

| Field | Meaning |
| --- | --- |
| `id` | Tool enum value and provider suffix. Use lowercase letters, digits and hyphens. |
| `command`, `args`, `env` | Exact child process launch. `env` is layered over the scrubbed parent environment. |
| `permission` | One-shot delegation policy. `reject` (default) denies requests, `ask` lets the parent agent review each request, and `allow` grants requests. Automatic decisions prefer `*_once`, then `*_always`, then cancel the request. |
| `sessionPermission` | Permission policy for interactive multi-turn ACP sessions: `ask` (default interactive approval cards), `allow`, or `reject`. Auto-policies prefer `*_once` and fall back to `*_always` (or `cancelled` if unmatched). Permission prompts with only `toolCallId` reuse cached `tool_call` context, and `$/cancel_request` cancels pending prompts and questions cleanly with `-32800`. |
| `model`, `effort` | Defaults applied through ACP session options when the agent advertises them. |
| `presetMode` | Optional preference (`agent` or `auto`) for new sessions. Omit both this field and `sessionOptions.mode` to use the agent's own mode. |
| `sessionOptions` | Other ACP config options applied by exact id, accepting non-empty strings or booleans (for example `{ mode: auto, fast: true }`; booleans send `type: 'boolean'`, and top-level `modes` are also supported via `session/set_mode`). Static `sessionOptions` rejects empty or whitespace-only strings. An id the agent does not advertise fails startup with the available ids. |
| `mcpServers` | Optional per-profile MCP servers (`stdio`, `http`, or `sse`; `env` and `headers` accept records or `{ name, value }[]`). Merged with global `mcpServers` by `name`, overriding matches in place. Never exposed as an `ask_acp` tool argument. |
| `modelConfigId`, `effortConfigId` | Exact config option ids when automatic discovery by category/id is wrong for a vendor. |
| `timeoutMs` | Optional per-profile cancellation budget in milliseconds; inherits plugin `timeoutMs` when omitted (unlimited by default), or `0` to disable an inherited plugin timeout. |
| `idleTimeoutMs` | Optional per-profile idle hibernation timeout in milliseconds for resumable (`session/resume` or `session/load`) interactive sessions (`0`–`2147483647`); `0` disables idle hibernation for that profile while omitting inherits `sessionIdleTimeoutMs`. |
| `teardownMode` | Optional child teardown strategy: `kill` (default EOF-first ladder with `terminate()` escalation) or `detach` (for stdio bridge processes attached to an external daemon: closes `stdin` on idle hibernation, `disconnect`, or `dispose` without escalating to `terminate()`, while forced stop `cancel(id, true)` and delegation timeouts still terminate runaway bridges). |
| `autoLoad` | Optional boolean (defaults to `false`). When `true`, selecting this profile on the main-view New Session Hero with a non-empty working directory automatically preloads (`stage`) the ACP client once per selection without retry loops after cancel, close, failure, or process exit. |

Plugin-wide fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `toolName` | `ask_acp` | Model-facing tool name. |
| `maxDepth` | `1` | Maximum delegation depth. `0` disables the tool. |
| `timeoutMs` | None (unlimited) | Optional default cancellation budget in milliseconds for delegation; omit or set `0` for no time limit. |
| `maxOutputChars` | 100000 | Maximum number of Unicode code points retained from the delegation final answer. |
| `delegation` | `false` | Register the model-facing `ask_acp` delegation tool. Turning it off keeps `acp:<id>` providers registered and does not interrupt running tasks or pending approvals. |
| `sessions` | `true` | Enable interactive multi-turn ACP session routes and UI panel when `connection` / `layout` services exist. |
| `mcpServers` | `[]` | Optional global MCP server definitions (`stdio`, `http`, or `sse`) forwarded to every ACP agent and overridable per profile by `name`. Fails clearly if an agent lacks `mcpCapabilities.http` or `mcpCapabilities.sse`. |
| `defaultCwd` | workspace default | Optional default working directory pre-filled when creating interactive ACP sessions. |
| `sessionTimeoutMs` | `profile.timeoutMs` or none (unlimited) | Optional per-turn prompt cancellation timeout in milliseconds for interactive ACP sessions; omit or set `0` for no time limit (`0` overrides `profile.timeoutMs`). |
| `sessionIdleTimeoutMs` | 15 minutes | Optional idle hibernation timeout in milliseconds for resumable (`session/resume` or `session/load`) interactive sessions; set `0` to disable hibernation. |
| `disposeEofGraceMs` | 6000 | Grace before forced termination. On cancellation, this includes time to answer in-flight permission requests before closing stdin. |
| `disposeGraceMs` | 3000 | Bound for the terminal escalation and the managed-range wait. |

## Use

`ask_acp` is disabled by default. Enable **One-shot delegation (`ask_acp`)**
in **Plugins → ACP agent profiles** or set `delegation: true` in `cordis.patch.yml`.
Once enabled, the parent model calls one tool.
By default it returns as soon as the child starts:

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
With a fixed policy, add `wait: true` to get the final text inline.

With `permission: ask`, `ask_acp` always runs in the background, even with `wait: true`.
When a child requests permission, the activity shows **Waiting for approval from the main agent**.
The parent can investigate, do other work or ask you before responding, even across turns.
The temporary `answer_acp_permission` tool lists pending requests with `{}`.
Pass `requestId` and `decision` (`reject` or `allow_once`) to answer one.
Approval requires a single unambiguous one-time grant option.
Withdrawal, task completion and plugin unload invalidate the request ID.
Any configured timeout keeps running.
Direct provider calls lack the delegation reply channel and cancel `ask` requests.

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
For inline calls, the budget also covers the wait for the child to exit.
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

### Interactive ACP sessions (native New Session Hero & composer)

Set **New session mode** (**DSH preset** / **ACP agent** / **Last used**,
default **DSH preset**) and **Default agent** in the ACP plugin settings.
With `@miorin/dsh-workspace-default-preset` installed, right-click a workspace
and choose **New session mode** or an agent under **Default**.
New blank sessions resolve workspace mode before global mode (falling back
to **DSH preset** when no ACP agent is enabled).
When starting in ACP mode, the selected agent uses the workspace choice, then the last used agent (only
when global **New session mode** is **Last used**), then the global default agent,
then the first enabled agent, skipping unavailable entries.
Each blank session retains its mode, selected agent, and temporary options
across **DSH presets** / **ACP agents** tab switches and navigation to other conversations and back.
Switching workspaces from the Hero workspace chip carries the current blank session's selection and temporary options
to the target blank session, whereas opening a new session from the sidebar uses that workspace's defaults.
There is no separate ACP panel, sidebar launcher, collapsed-sidebar quick button, or `acp.session.new` shortcut;
when interactive sessions are disabled or no ACP profile is enabled, the native preset picker takes over cleanly.
Interactive conversations are real DSH native sessions (`session-<uuid>`), so sidebar search, pinning, watching,
and archiving work directly on them; right-click a row or press `Shift+F10` for ACP-specific lifecycle actions.
Opening history leaves the agent asleep, and older records without a unique workspace match appear
in the ungrouped section.

Activity hub shows one row per live managed ACP process, including preloaded and idle clients.
The row shows how many approvals need attention.
Review them individually, return to the conversation, or stop the process from its menu.
Clicking a preloaded row lands on DSH's native **New Session** Hero in ACP mode.
The row disappears on exit and the sidebar keeps the conversation.

- **Launch on first message from the native Hero**.
  Pick a workspace (or Git Worktree) and ACP agent in the native Hero.
  You can preload the client from the Hero options row to configure it before sending, or enable per-profile `autoLoad`
  so selecting that profile automatically preloads the client once per selection (never looping
  after manual cancel/close, failure, or process exit, while manual **Load ACP client** stays available).
  Switching back to **DSH presets** on the same blank session keeps an already preloaded client warm;
  switching agents, clicking refresh, or changing `cwd` without `autoLoad` closes it.
  Before preloading, the Hero composer renders offline controls from previously observed options and catalogs:
  model and reasoning effort changes persist per profile across sessions (preserving `""` when the agent advertises it,
  such as `"Provider default"`, while static `profile.sessionOptions` continues rejecting empty
  or whitespace strings), and permission mode or extra options apply only to the current blank session
  without overwriting the observed baseline.
  The first message inherits the blank session's workspace and effective `cwd`
  (including worktree checkouts): agentless blank sessions are adopted in place,
  while live `Agent`-owned blank sessions trigger a fresh ACP-owned native V4 `Session`
  and switch `main.conversation` seamlessly (leaving the `0`-turn blank session clean for reuse
  and ensuring **Let DSH take over** starts a fresh native `Agent` at `lastTurn === N`).
  With the optional Sent message motion plugin on, the native input box moves to that message's place in the chat.
- **Model presets**.
  With [`@miorin/dsh-model-presets`](https://www.npmjs.com/package/@miorin/dsh-model-presets) enabled,
  open the model menu of a preloaded client or an existing conversation to save, apply, and manage presets.
  Each profile has its own list and recent choices.
  Edit previously seen models and effort levels in Model presets settings without starting the agent.
  If a switch or restore fails, the menu shows the actual selection and reason.
  The draft, attachments, and queue stay in place.
  Choose a valid combination, then send again.
  If all choices disappear, confirm the agent’s current configuration first.
  Manual selection works without the plugin.
- **ACP approval & structured questions**. Interactive sessions advertise `clientCapabilities.elicitation.form: {}`
  and `clientCapabilities.session.configOptions.boolean: {}`,
  and parse `agentCapabilities.promptCapabilities` (`image`, `audio`, `embeddedContext`).
  One-shot delegation (`ask_acp`) omits form elicitation and declines incoming elicitations to stay non-blocking,
  and `sessionPermission` never auto-answers questions.
  Unknown non-empty elicitation property types (and non-choice arrays) decline
  with `unsupported-property`, `empty-confirm` applies only when `properties` is empty,
  and malformed schemas fail with JSON-RPC `-32602` (`bad-schema`).
  Inbound `elicitation/create` and `session/request_permission` received during startup decline
  or cancel instead of returning `-32601`.
  With Activity hub enabled, select a running session to open it, a pending approval to review its command,
  changes and options, or a pending question to answer choices, custom text, numbers or confirmations in place
  without disturbing the composer draft; notices dock cleanly under the composer via `conversation.composer.dock`,
  the source link takes you to the conversation, and Escape or an outside click closes without answering.
  Without Activity hub, the composer is replaced temporarily only while a permission request
  or unminimized question is active: standard 2-option (`allow_once`, `reject_once`)
  and 4-option remember approvals use DSH's native `conversation.approval.card`
  (with `callId` when linked), non-standard option sets fall back to `AcpApprovalDock`,
  and minimizing `AcpQuestionDock` restores the native `InputBar` with a reopen strip in `conversation.input.dock`.
  Settled questions are logged as native `ask_user_question` tool events so DSH renders its built-in transcript card.
- **Embedded native composer, attachments, TodoPanel & ContextMeter**: ACP sessions keep DSH's native `InputBar`
  and Lexical `DraftEditor` active, injecting mode/config/preload/takeover chips
  and the combined two-level `Model + Reasoning effort` selector through `conversation.input.*`
  with the Send/Queue/Steer/Stop button portaled to the rightmost edge so Voice Input never shifts it.
  Active ACP submissions route through native `SessionInputShell.submit()` for editor freeze,
  slash-command adjudication, reference/quote expansion, and suffix-preserving draft clearing
  with a single native `InputBar` error `Toast` on failure.
  The trailing control uses a single primary blue button posture (Stop, or red Force Stop while cancelling,
  when empty or read-only; Send/Queue/Steer while typing, showing Stop beside a circular arc spinner only
  while a follow-up submission is in flight) and stays compatible with `dsh-composer-queue-indicator`
  by keeping `aria-label` fixed on modifier hold and setting `aria-busy="false"` only
  on steerable plain drafts (`Cmd/Ctrl+Click` also complements directly when steering is supported).
  See [DESIGN.md](DESIGN.md) for the full composer and queue specification.
  `Enter` and `Cmd/Ctrl+Enter` capture guards CJK IME composition (including a 10 ms `compositionend` window),
  trigger popups, and claimed leading `/` commands.
  Image attachments (`png`, `jpeg`, `webp`, `gif`) are encoded and stored as native V4 image blocks
  when the agent advertises `promptCapabilities.image`, and rejected with a localized error
  while preserving the draft when unsupported or larger than 22 MB each.
  Other files use `resource_link` when `embeddedContext` is supported and a path or URI is available.
  Otherwise the agent gets a text description, which may be just a file name if there is no location or summary.
  `conversation.blocks` enforces read-only locks for missing profiles
  or remote session IDs, non-resumable exited sessions, and failed resumes,
  and a thin `ctx.conversation.{sendSession,send,cancel}` wrapper routes programmatic callers cleanly
  and restores on unload.
  Native `TodoPanel` renders `todo/write` plan updates directly (no separate `AcpPlanDock`),
  and native `ContextMeter` always renders context occupancy:
  the Host splits cumulative multi-step `PromptResponse.usage` across `assistant/attempt`
  and `assistant/message` against `usage_update.used`, and the Client bridges live `usage_update` (`used / size`)
  into the session's `contextPressure` projection (restoring the native projection on release or unload).
  `NativeSessionBridge` defers empty `pending` tool advertisements until `tool_call_update`, `elicitation/create`,
  or turn settlement supplies arguments (reading `ToolCall.name` and optional `_meta` hints),
  maps step/todo, patch, code, web search, glob, skill, subagent, plan submission,
  and multi-dialect file/edit/command calls onto native DSH tool cards (keeping `todo/write` after `tool/call`),
  and registers a dedicated `tool.call.toolview` renderer (`key: 'acp_tool'`) covering all 10 standard ACP `ToolKind`s,
  8-locale titles, `update_focus` denoising, prettified MCP names, `locations` links, `meta.diffs`, and unwrapped I/O.
  `contentBlockText` projects `resource`, `resource_link`, and media `ContentBlock`s into readable text.
  Follow-up queues and read-only takeover banners dock in `conversation.input.dock`,
  synchronizing with `ui-chat` session-detail preferences (`transcriptView`, `collapseTiming`, and `foldedReplies`),
  `ui-conversation` `busyEnter`, and conversation column width.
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
- **Local glossary review**. With **Draft glossary** enabled, click the suggestion count in the toolbar.
  Click a term in the sentence to switch spellings, then accept one change or apply all selected changes.
  This works for typed and pasted text too, even without a microphone.
- **Queued follow-ups**. The host saves the text, images and other file references before it accepts a queued message.
  While an enqueue request is in flight, the dock shows an optimistic echo row (`data-submission-echo`)
  and keeps existing rows mounted and locked across intermediate SSE updates.
  The queue dock matches DSH's native layout: a single item renders headerless with a leading queue icon,
  two or more items collapse behind a count header (staying open while editing, recovering edits,
  or holding uncertain rows), attachment chips use `FileTypeIcon`, text renders through `conversation.user.text`
  when available, and actions follow `[Edit, Remove, Send/Steer]` (`[Save, Cancel]` while editing).
  If saving fails, your draft stays in the composer.
  When a turn finishes normally and the agent is still connected, the host sends follow-ups
  in order to the same ACP session even if you reload or close the page;
  an enqueue racing right after a normal `end_turn` idle transition (empty queue,
  no blockers) falls back seamlessly to `session/prompt` without writing to `queued_prompts`,
  while abnormal endings, non-empty queues, or recipient changes still reject with `409`.
  After a stop, error, archive or restart, open the conversation to review, edit or remove pending messages.
  If delivery is uncertain, check the chat history before resending or removing the message.
  Automatic delivery stops at the first uncertain message.
  Bulk steering pauses until you resolve it.
- **Mid-turn steering (`_session/steering`)**.
  When the ACP agent advertises top-level `_meta.steering.supported: true` in `initialize` (such
  as steering-enabled `codex-acp` and `claude-agent-acp`), running turns follow DSH's `busyEnter` setting
  with `Cmd/Ctrl+Enter` switching between queueing and steering, offer per-item Steer controls in the queue dock,
  and steer all queued prompts in FIFO order on empty-draft `Cmd/Ctrl+Enter`.
  Requests opt into `idleBehavior: 'promptRequired'` so an idle race falls back cleanly
  to a Host-owned `session/prompt`.
  When the agent lacks steering support, a question or approval is pending, or a background turn has no active prompt
  to steer, only queueing is available; the Steer button stays visible and disabled with a tooltip naming the reason.
- **Archive and resume**. Use DSH's sidebar to archive a conversation.
  The plugin has no separate delete action.
  Archiving disconnects the local process and keeps the chat history, remote session ID, and known agent capabilities.
  It never requests remote deletion.
  If archiving interrupts a turn or a wake, queued prompts stay paused.
  Unarchiving makes the history visible without starting the agent.
  Sending a message, waking the agent, or changing a session option reconnects using the original ID.
  The plugin uses `session/resume` when advertised and otherwise uses `session/load` if supported.
  It suppresses duplicate history and includes `mcpServers` even when the list is empty.
  Recovery can fail if the ID is missing, the context was lost when the process exited, or the remote session expired.
  If recovery fails, the conversation becomes read-only.
  The plugin explains why and keeps your draft.
  It never calls `session/new` to continue an existing conversation.
  If the session menu still offers **Wake process**, use it to retry.
  Choose **Let DSH take over** or start a new conversation.
- **Disconnect and attach external sessions**.
  Outbound RPC timeouts emit `$/cancel_request` and remove pending entries.
  A graceful disconnect or hibernation sends a bounded `session/close` when supported.
  `GET /api/acp-agents/sessions/external`
  and the `acpSessions` companion service expose `listExternalSessions` (`session/list`)
  and `attachExternalSession` (`attach_external`, preferring `session/load` replay
  or creating an empty local session on `session/resume`-only agents).
  DSH's sidebar handles session lists.
  Authentication RPCs (`authenticate`, `logout`) are intentionally excluded because external CLIs own their login state.
- **Let DSH take over**. Finish active work and resolve approvals and pending questions,
  then click **Let DSH take over** in the composer footer or **Let DSH take over…** in the session header menu.
  The button is also available in the read-only banner.
  The confirmation dialog lists any remaining blockers.
  Choosing **Force takeover** cancels the current turn and discards pending approvals and unanswered questions.
  If the queue changes, confirm again. Queued prompts are removed only after the handoff is saved.
  DSH checks the default agent preset and storage first.
  If saving fails, check storage and retry the handoff.
  If the native agent has already started, sending pauses until the handoff succeeds.
  Once it takes over, you keep your history and continue in the same chat.
  You can fork the session in DSH, but you can't switch it back to ACP.
  With a valid remote session ID and explicit support for deletion, the dialog shows a red warning and a trash icon.
  The plugin tries `session/delete` for that ID only after you confirm, DSH takes over,
  and the plugin saves the handoff.
  It reuses an idle connection or makes the attempt in the background.
  Even if remote deletion fails, DSH keeps control of the conversation.
- **Proactive updates.** When a connected agent sends output while idle, the plugin opens a separate turn.
  Its compact header identifies the source and explains what triggered it.
- **Companion plugins.** `@miorin/dsh-acp-agents/companion` defines two optional Cordis services.
  On the Host, `acpSessions` lets plugins inspect conversations, check ownership
  with `isAcpOwned(id)`, and subscribe to changes.
  It does not expose raw extension frames or let plugins inject messages or turns.
  On the Client, `acpActiveSession` tracks the current view, conversation, profile, and workspace.
  `getHeroTarget()` reports the current selection for new chats.
  The choice at send time determines the recipient.
  `getAgentRoster()` returns the enabled agents, global `defaultMode`, and global default agent selection.

All 8 UI locales live in `locale/*.json` as a single source of truth; the browser bundle trims host-only keys
and enables syntax/whitespace minification.

## Limits

- **Delegation vs. interactive sessions.** `ask_acp` returns the final assistant text
  to the parent model and declines `elicitation/create` prompts without blocking.
  Multi-turn follow-ups, rich tool diffs/terminals, human permission approval (`sessionPermission: ask`),
  and interactive structured questions run inside interactive ACP sessions launched
  from the native **New Session** Hero.
- **Permission scope.** All three policies apply only to incoming `session/request_permission` requests.
  Autonomous modes such as `mode: auto` or Codex's `mode: agent` can act without asking.
  This plugin provides no additional sandbox.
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
