# Changelog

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
