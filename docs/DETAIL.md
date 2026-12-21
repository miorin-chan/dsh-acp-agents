Delegate tasks or chat interactively with external ACP agents inside native DSH sessions.
Pick a configured profile, and optionally select a model or reasoning level when that agent exposes ACP session options.

For standalone delegation, `ask_acp` returns as soon as the child starts (or pass `wait: true`
for the final text inline), and each profile also registers a `/acp-<profile> <task>` slash command.
Use `title` to name delegated runs, then expand the ACP card in the root session's subagent menu to follow progress.

Open **New ACP Session** to start a conversation backed directly by a native DSH session (`session-<uuid>`).
Read history in the native conversation view, manage live processes and approvals in Activity hub,
and choose **Let DSH take over** from the session menu to release ownership in place with zero copy.

[Read the English user guide](https://github.com/miorin-chan/dsh-acp-agents/blob/main/README.md)
