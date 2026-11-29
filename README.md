# ACP agent profiles

[简体中文](README.zh.md)

Adds one `ask_acp` tool and per-profile slash commands (`/acp-<profile> <task>`)
that delegate a standalone task to an external [ACP](https://agentclientprotocol.com) agent.
The tool chooses a configured profile, and optionally a model and reasoning level,
when that agent exposes ACP session configuration options.
In interactive UIs that provide DSH's command registry, each configured profile also exposes a slash command (such
as `/acp-codex <task>`) that launches the same background delegation directly from the composer.

By default the call starts the child and returns at once; the answer arrives later as a completion notice.
Pass `wait: true` when you want the final text in the same call.

DSH already provides an official one-shot ACP subagent backend (`@deepseek-ai/dsh-subagent-acp`).
This bundle keeps that one-shot model and its stdin-EOF-first teardown,
and adds what the official backend deliberately omits: one tool across several vendors,
and runtime model selection through `session/set_config_option` with profile defaults for model and effort.

## Requirements

- DSH `0.2.2-rc.5`.
- At least one ACP agent installed and signed in on the host, for example `npx -y @agentclientprotocol/codex-acp`
  or `npx -y @agentclientprotocol/claude-agent-acp`.

The child agent runs as your user account.
It is not sandboxed by this plugin, and DSH's permission preset does not apply to it.

## Install

From this checkout:

```sh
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
| `permission` | Answers incoming `session/request_permission` requests only. `reject` (default) selects `reject_once`/`reject_always` when offered (falling back to `cancelled`); `allow` selects `allow_once`/`allow_always`. During cancellation every request receives `cancelled`. Neither option is a sandbox or constrains autonomous modes. |
| `model`, `effort` | Defaults applied through ACP session options when the agent advertises them. |
| `sessionOptions` | Other ACP config options applied by exact id, such as `{ mode: auto }`; an id the agent does not advertise fails startup with the available ids. |
| `modelConfigId`, `effortConfigId` | Exact config option ids when automatic discovery by category/id is wrong for a vendor. |
| `timeoutMs` | Per-profile cancellation budget. |

Plugin-wide fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `toolName` | `ask_acp` | Model-facing tool name. |
| `maxDepth` | `1` | Deepest delegation depth allowed to call the tool or slash commands; `0` disables both. |
| `timeoutMs` | 15 minutes | Default cancellation budget. |
| `maxOutputChars` | 100000 | Maximum number of Unicode code points retained from the final answer. |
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
  cwd: "."
})
```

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
DSH 0.2.2-rc.5 exposes these cards for the root session's own delegations.
Its menu opens once a catalog entry or shared task is available.
A first inline call (`wait: true`) or failed launch can therefore return its answer or error in the conversation
before there is a menu to open.

Every delegation appends two constraints to the task: run git and build commands inside the workspace
without requesting an unsandboxed bypass (for example Antigravity's `BypassSandbox`),
and after a denied permission request continue with what remains and finish
with a written report naming the denial and the remaining work.
If the child still ends with empty text after a denied request, the result carries a diagnostic with the denial
and observed tool counts instead of a silent empty completion.

`timeoutMs` covers startup and the prompt.
The tool starts the clock when called, including time spent waiting for DSH to start the provider.
Direct `acp:<profile>` calls start the clock when the provider is invoked.
Both use the profile timeout or the plugin default.
A tool call can override it in either direction.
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

When DSH provides the `commands` service, each configured profile registers a slash command named `/acp-<id>`
(with the default profiles: `/acp-codex`, `/acp-claude`, and `/acp-antigravity`):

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
Command descriptions and replies follow the DSH interface language and update automatically
when the locale setting changes.

Slash command rules and limits:

- **Defaults only.** Inline flags (`model`, `effort`, `wait`, `cwd`) and composer attachments are not accepted;
  use `ask_acp` when you need per-call overrides or synchronous `wait: true`.
- **Prefix and conflicts.** Every command uses the `acp-` prefix (`/acp-<id>`),
  so profile ids never shadow DSH's built-in or client commands.
  Duplicate registration conflicts warn and skip only the colliding command while keeping the remaining commands,
  `ask_acp`, and all providers available.
- **Headless and depth limits.** Headless hosts without the `commands` service still mount all providers and `ask_acp`.
  Setting `maxDepth: 0` or configuring no profiles skips command registration,
  and nested sessions check `maxDepth` at invocation time.

## Limits

- **One-shot.** The child cannot be continued; every call starts a fresh agent process and session.
- **Final answer.** The parent receives the child's final assistant text.
  The progress view shows tool titles and counts.
  Tool arguments, results, plans, and reasoning stay with the external agent.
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
