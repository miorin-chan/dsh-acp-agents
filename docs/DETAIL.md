Delegate tasks or chat interactively with external ACP agents.
Pick a configured profile, and optionally select a model or reasoning level when that agent exposes ACP session options.

For standalone delegation, `ask_acp` returns as soon as the child starts (or pass `wait: true`
for the final text inline), and each profile also registers a `/acp-<profile> <task>` slash command.
Use `title` to name delegated runs, then expand the ACP card in the root session's subagent menu to follow progress.

Open **ACP** in the upper left and select **+** on the tab bar to start a session.
Open existing sessions from Activity hub or the panel’s history menu.
The full-stage panel renders native diffs, terminal outputs, streamed Markdown, `session/load` resume on restart,
and interactive per-request permission approvals (`sessionPermission: ask`).
It also supports per-profile keep-alive and detach teardown policies, autonomous wake turns (`kind: 'wake'`),
and optional Host/Client companion plugin services (`acpSessions` / `acpActiveSession`).

Requires DSH 0.2.3-alpha.4 and a signed-in vendor CLI.
Configure profiles, `sessionPermission`, `sessions`, and `maxDepth` in the bundle row.

[Read the English user guide](https://github.com/miorin-chan/dsh-acp-agents/blob/main/README.md)
