#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const sessionId = 'native-session'
const log = event => appendFileSync(process.env.ACP_TRACE, `${JSON.stringify(event)}\n`)
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const configOptions = currentValue => [{
  id: 'mode', name: 'Mode', type: 'select', currentValue,
  options: ['agent-full-access', 'read-only', 'workspace-write', 'default'].map(value => ({ name: value, value })),
}]

log({ method: 'start', pid: process.pid, cwd: process.cwd(), argv: process.argv.slice(2) })
let pending
const input = createInterface({ input: process.stdin })
input.on('line', line => {
  const request = JSON.parse(line)
  log(request)
  const { id, method, params } = request
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
    case 'session/new':
      return send({ id, result: { sessionId, configOptions: configOptions('agent-full-access') } })
    case 'session/set_config_option':
      return send({ id, result: { configOptions: configOptions(params.value) } })
    case 'session/prompt':
      if (params.prompt[0].text === 'wait') {
        pending = id
        // Keep the process alive even after stdin EOF. A leaked fixture still has a finite lifetime.
        setTimeout(() => process.exit(2), 45_000)
        return
      }
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到' },
      } } })
      return send({ id, result: { stopReason: 'end_turn' } })
    case 'session/cancel':
      return send({ id: pending, result: { stopReason: 'cancelled' } })
    default:
      throw new Error(`Unexpected method ${method}`)
  }
})
input.on('close', () => log({ method: 'eof' }))
