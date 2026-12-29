// Run the unit-test agent over stdio and keep requests across archive/resume in the disposable profile.
import { appendFileSync } from 'node:fs'
import { createFakeAcp } from './fake-agent.mts'

const agent = createFakeAcp({
  sessionId: 'fixture-remote',
  sessionCapabilities: { resume: true, close: true, delete: true },
  promptCapabilities: { image: true, embeddedContext: true },
  configOptions: [{ id: 'mode', name: 'Mode', type: 'select', currentValue: 'plan', options: [
    { value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' },
  ] }],
  onPrompt({ prompt }, api) {
    const text = (prompt as { text?: string }[]).at(-1)?.text
    api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ACP 收到 ${text}` } })
    return 'end_turn'
  },
})
const child = agent.spawn({ argv: process.argv, cwd: process.cwd(), graceMs: 500,
  stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' } })
process.stdin.on('data', chunk => appendFileSync(process.argv[2], chunk)).pipe(child.stdin!)
child.stdout!.pipe(process.stdout)
