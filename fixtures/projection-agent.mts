// Stdio peer for check-live-projection.mts. Hold turn three open until the Web test has read it.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { createFakeAcp } from './fake-agent.mts'

assert.match(process.cwd(), /[/\\]dsh-acp-web-[\w-]+[/\\]project$/)
const record = (event: string) => appendFileSync('acp-events', `${event}\n`)
record('spawn')
const peer = createFakeAcp({
  loadSession: true,
  onLoadSession() { record('load') },
  async onPrompt(params, api) {
    record('prompt')
    assert.deepEqual(params.prompt, [{ type: 'text', text: 'Recheck' }])
    api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking dates' } })
    api.update({ sessionUpdate: 'tool_call', toolCallId: 'old', kind: 'execute', title: 'Date checks', status: 'in_progress' })
    if (process.argv.includes('--permissions')) {
      const options = [{ optionId: 'no', name: 'Reject once', kind: 'reject_once' },
        { optionId: 'yes', name: 'Allow once', kind: 'allow_once' }]
      // Only descriptive ACP requests are sent, no command is ever executed.
      await Promise.all(['first', 'second'].map(async label => {
        const answer = await api.requestPermission({ options, toolCall: {
          title: `Review ${label}`, kind: 'execute', rawInput: { command: `echo PRIVATE-${label}` },
        } })
        assert.deepEqual(answer, { outcome: { outcome: 'selected', optionId: 'no' } })
      }))
    }
    const deadline = Date.now() + 45_000
    while (!existsSync('finish-checks')) {
      if (process.stdin.readableEnded || Date.now() >= deadline) return 'cancelled'
      await pause(50)
    }
    api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'old', status: 'failed',
      rawOutput: { exitCode: 7, stdout: 'PRIVATE-third-output' } })
    api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Timezone failed' } })
    return 'end_turn'
  },
})
const child = peer.spawn({ argv: process.argv, cwd: process.cwd(), graceMs: 1000,
  stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' } })
process.stdin.pipe(child.stdin!)
child.stdout!.pipe(process.stdout)
await child.done
record('eof')
