# ACP agent profiles

[简体中文](README.zh.md)

Adds one `ask_acp` tool that delegates a standalone task to an external [ACP](https://agentclientprotocol.com) agent.
The tool chooses a configured profile, and optionally a model and reasoning level,
when that agent exposes ACP session configuration options.

By default the call starts the child and returns at once; the answer arrives later as a completion notice.
Pass `wait: true` when you want the final text in the same call.

DSH already provides an official one-shot ACP subagent backend (`@deepseek-ai/dsh-subagent-acp`).
This bundle keeps that one-shot model and its stdin-EOF-first teardown,
and adds what the official backend deliberately omits: one tool across several vendors,
and runtime model selection through `session/set_config_option` with profile defaults for model and effort.

## Requirements

- DSH `0.2.2-rc.5`.
- At least one ACP agent installed and signed in on the host, for example `opencode acp`,
  `npx -y @agentclientprotocol/codex-acp`, or `npx -y @agentclientprotocol/claude-agent-acp`.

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

The bundle ships one OpenCode profile so a first run works on a machine with OpenCode installed:

```yaml
profiles:
  - id: opencode
    label: OpenCode
    command: opencode
    args: [acp]
    permission: reject
    model: opencode/deepseek-v4.1-flash-free
```

Edit the bundle row's `config` to add vendors.
Disable or remove the OpenCode profile if that CLI is not installed.

## Configure profiles

Add an id-targeted row to the profile's `cordis.patch.yml`, or edit the bundle row before installing:

```yaml
- id: dsh-acp-agents
  name: '@miorin/dsh-acp-agents'
  config:
    toolName: ask_acp
    profiles:
      - id: opencode
        label: OpenCode
        command: opencode
        args: [acp]
        permission: reject
        model: opencode/deepseek-v4.1-flash-free
      - id: codex
        label: Codex
        command: npx
        args: ['-y', '@agentclientprotocol/codex-acp']
        permission: reject
        effort: high
      - id: claude
        label: Claude Code
        command: npx
        args: ['-y', '@agentclientprotocol/claude-agent-acp']
        permission: reject
      - id: antigravity
        label: Antigravity
        command: agy
        args: [acp]
        permission: reject
```

| Field | Meaning |
| --- | --- |
| `id` | Tool enum value and provider suffix; lowercase letters, digits, hyphens. |
| `command`, `args`, `env` | Exact child process launch. `env` is layered over the scrubbed parent environment. |
| `permission` | `reject` (default) answers every `session/request_permission` with `cancelled`; `allow` selects the first `allow_once`/`allow_always` option. |
| `model`, `effort` | Defaults applied through ACP session options when the agent advertises them. |
| `sessionOptions` | Other ACP config options applied by exact id, such as `{ mode: auto }`; an id the agent does not advertise fails startup with the available ids. |
| `modelConfigId`, `effortConfigId` | Exact config option ids when automatic discovery by category/id is wrong for a vendor. |
| `timeoutMs` | Per-profile cancellation budget. |

Plugin-wide fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `toolName` | `ask_acp` | Model-facing tool name. |
| `maxDepth` | `1` | Deepest delegation depth allowed to call the tool; `0` removes it. |
| `timeoutMs` | 15 minutes | Default cancellation budget. |
| `maxOutputChars` | 100000 | Cap on the final text returned to the parent. |
| `disposeEofGraceMs` | 6000 | How long a child may take to exit after stdin closes. |
| `disposeGraceMs` | 3000 | Bound for the terminal escalation and the managed-range wait. |

## Use

The parent model calls one tool. By default it returns as soon as the child starts:

```text
ask_acp({
  profile: "codex",
  model: "gpt-5.4",
  effort: "high",
  prompt: "Review this module for race conditions.",
  cwd: "."
})
```

The result is `started` plus the child's name, and the child's answer arrives later as a completion notice.
Add `wait: true` to hold the call open and get the final text inline instead.

`model` and `effort` are applied after `session/new` by finding the advertised config option
and calling `session/set_config_option`.
`maxDepth` uses the caller's real delegation depth, so a nested subagent only sees the tool when the cap allows it.
If the agent does not advertise the requested option, the run fails before the prompt with the available values,
instead of silently using the default.

## Limits

- **One-shot.** The child cannot be continued; every call starts a fresh agent process and session.
- **Final text only.** Tool calls, plans, reasoning, and usage stay in the child's own session.
  The parent receives the final assistant text.
- **No human approval.** `permission: reject` can block tasks that need edits or commands;
  `permission: allow` grants every request.
  Neither is a sandbox.
- **No global model picker.** Profiles and their models appear in this tool, not in DSH's model selector.
  ACP agents are not LLM routes.
- **Background by default.** The tool call ends before the child does, so a completion notice carries the answer;
  cancellation after that point comes from the session or the configured timeout, not from the tool call.
- **Vendor-specific options.** Model and effort selection works only when the agent exposes ACP config options.
  Otherwise pin them in the vendor's own command, args, environment, or config file.
- **Cost is not tracked by DSH.** The parent session does not meter the child's usage;
  the child's subscription or API key pays for it.

[Project documentation](docs/README.md)
