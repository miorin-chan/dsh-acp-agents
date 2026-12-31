// Run the unit-test agent over stdio and keep requests across archive/resume in the disposable profile.
import { appendFileSync } from 'node:fs'
import { createFakeAcp } from './fake-agent.mts'

function modelOptions(model: string, effort: string) {
  return [
    { id: 'model', type: 'select', name: 'Model', currentValue: model, options: [
      { value: 'a', name: 'Alpha' }, { value: 'b', name: 'Beta' },
    ] },
    { id: 'effort', type: 'select', name: 'Effort', currentValue: effort, options: [
      { value: 'low', name: 'Low' }, model === 'a' ? { value: '', name: 'Default' } : { value: 'high', name: 'High' },
    ] },
  ]
}

const agent = createFakeAcp({
  sessionId: 'fixture-remote',
  sessionCapabilities: { resume: true, close: true, delete: true },
  promptCapabilities: { image: true, embeddedContext: true },
  configOptions: process.argv.includes('--models') ? modelOptions('a', '') : [{ id: 'mode', name: 'Mode', type: 'select', currentValue: 'plan', options: [
    { value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' },
  ] }],
  onSetConfig: ({ configId, value }) => configId === 'model' ? modelOptions(String(value), 'low') : undefined,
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
