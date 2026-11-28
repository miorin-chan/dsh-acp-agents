Ask one external ACP agent for a standalone answer.
Pick a configured profile, and optionally a model or reasoning level when that agent exposes ACP session options.

By default the call returns as soon as the child starts, and the answer arrives later as a completion notice.
Pass `wait: true` to get the final text in the same call.

The child runs once. It has its own tools and context; this plugin does not show its tool calls or meter its cost.
Permission requests are answered by the profile's fixed `reject` or `allow` policy, not by a sandbox.

Requires DSH 0.2.2-rc.5 and a signed-in vendor CLI.
Configure profiles and the `maxDepth` cap in the bundle row.
