Ask one external ACP agent for a standalone answer.
Pick a configured profile, and optionally a model or reasoning level when that agent exposes ACP session options.

The child runs once and returns its final text.
It has its own tools and context; this plugin does not show its tool calls or meter its cost.
Permission requests are answered by the profile's fixed `reject` or `allow` policy, not by a sandbox.

Requires DSH 0.2.2-rc.5 and a signed-in vendor CLI.
Configure profiles in the bundle row.
