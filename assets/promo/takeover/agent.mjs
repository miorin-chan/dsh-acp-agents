// 实拍用的 ACP agent 替身：只认一句请求，按脚本报告工具调用，再给出回复。
import { createInterface } from 'node:readline'

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const text = (value) => ({ type: 'content', content: { type: 'text', text: value } })

const configOptions = [
  { id: 'mode', name: 'Approval Preset', category: 'mode', type: 'select', currentValue: 'agent', options: [{ value: 'read-only', name: 'Read Only' }, { value: 'agent', name: 'Agent' }, { value: 'agent-full-access', name: 'Agent (full access)' }] },
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gpt-6.2-astra', options: [{ value: 'gpt-6.2-astra', name: 'gpt-6.2-astra' }, { value: 'gpt-6.2-sol', name: 'gpt-6.2-sol' }] },
  { id: 'reasoning_effort', name: 'Reasoning Effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
]
const STEPS = [
  ['read', '读取 src/player.ts', { path: 'src/player.ts' }, 1500],
  ['edit', '编辑 src/queue/state.ts', { path: 'src/queue/state.ts' }, 5200],
  ['edit', '编辑 src/player.ts', { path: 'src/player.ts' }, 3800],
  ['execute', 'npm test', { command: 'npm test' }, 4200],
]
const REPLY = `前半段改完了，18 条测试全部通过：

- 播放状态从 \`src/player.ts\` 拆到了 \`src/queue/state.ts\`
- 上一首、下一首改成从队列里取

后半段（循环和随机播放）还没动，思路写在 \`docs/queue.md\` 里。`

let sessionId = 'codex-demo'
async function prompt(id) {
  const update = (value) => send({ method: 'session/update', params: { sessionId, update: value } })
  update({ sessionUpdate: 'session_info_update', title: '重构播放队列' })
  for (const [i, [kind, title, rawInput, ms]] of STEPS.entries()) {
    update({ sessionUpdate: 'tool_call', toolCallId: `step-${i}`, title, kind, status: 'in_progress', rawInput })
    await sleep(ms)
    update({ sessionUpdate: 'tool_call_update', toolCallId: `step-${i}`, status: 'completed', content: [text(kind === 'execute' ? 'Tests  18 passed (18)' : 'ok')] })
  }
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: REPLY } })
  await sleep(300)
  send({ id, result: { stopReason: 'end_turn' } })
}

createInterface({ input: process.stdin }).on('close', () => process.exit(0)).on('line', (line) => {
  if (!line.trim()) return
  const { id, method, params = {} } = JSON.parse(line)
  const reply = (result) => send({ id, result })
  if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} }, promptCapabilities: { image: true, embeddedContext: true } }, agentInfo: { name: 'codex-acp', version: '0.0.0' } })
  else if (method === 'session/new') reply({ sessionId, configOptions })
  else if (method === 'session/resume' || method === 'session/load') { sessionId = params.sessionId; reply({ configOptions }) }
  else if (method === 'session/set_config_option') reply({ configOptions })
  else if (method === 'session/prompt') void prompt(id)
  else if (id !== undefined && method) reply({})
})
