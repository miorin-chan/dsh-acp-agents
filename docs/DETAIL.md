Delegate tasks or chat interactively with external ACP agents.
Pick a configured profile, and optionally select a model or reasoning level when that agent exposes ACP session options.

For standalone delegation, `ask_acp` returns as soon as the child starts (or pass `wait: true`
for the final text inline), and each profile also registers a `/acp-<profile> <task>` slash command.
Use `title` to name delegated runs, then expand the ACP card in the root session's subagent menu to follow progress.

Open **ACP** to start a conversation.
Find it in the workspace sidebar and manage running processes and approvals in Activity hub.
Review the live history, then let DSH take over or create an independent copy or branch.

[Read the English user guide](https://github.com/miorin-chan/dsh-acp-agents/blob/main/README.md)
