import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeAcp } from '../fixtures/fake-agent.mts'
import type { FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { deferred } from '../fixtures/session-harness.mts'
import { startAcpRun as rawStartAcpRun } from '../lib/acp.js'
import type { AcpActivity, AcpRunSpec } from '../src/lib/acp.ts'
const startAcpRun = rawStartAcpRun as unknown as typeof import('../src/lib/acp.ts').startAcpRun

async function observe(agent: FakeAgentOptions, overrides: Partial<AcpRunSpec> = {}) {
  const snapshots: AcpActivity[] = []
  const run = await startAcpRun({
    cwd: '/tmp/acp-activity',
    prompt: [{ type: 'text', text: 'test activity' }],
    parent: { id: 'parent' } as never,
    signal: new AbortController().signal,
  }, {
    command: 'fake-acp', args: [], env: {}, sessionOptions: {}, permission: 'reject',
    maxOutputChars: 100, disposeEofGraceMs: 50, disposeGraceMs: 50,
    spawn: createFakeAcp(agent).spawn,
    onActivity: snapshot => { snapshots.push(snapshot) },
    ...overrides,
  })
  try {
    return { snapshots, result: await run.result }
  } finally {
    await run.dispose()
  }
}

test('publishes the negotiated model and follows only config snapshots inside this turn', async () => {
  const model = (currentValue: string) => [{ id: 'vendor', currentValue }]
  const { snapshots } = await observe({
    configOptions: model('default'), models: { currentModelId: 'legacy' },
    onPrompt(_params, api) {
      api.update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Inspect model' })
      api.update({ sessionUpdate: 'config_option_update', configOptions: model('unrelated') }, 'other-session')
      api.update({ sessionUpdate: 'config_option_update', configOptions: model('changed') })
      api.update({ sessionUpdate: 'config_option_update', configOptions: [] })
      return 'end_turn'
    },
    afterPromptResponse(api) {
      api.update({ sessionUpdate: 'config_option_update', configOptions: model('too-late') })
      api.update({ sessionUpdate: 'tool_call', toolCallId: 'late', title: 'Too late' })
    },
  }, { model: 'selected', modelConfigId: 'vendor' })
  assert.deepEqual(snapshots, [
    { toolCalls: 0, model: 'selected' },
    { toolCalls: 1, model: 'selected', currentTool: 'Inspect model' },
    { toolCalls: 1, model: 'changed', currentTool: 'Inspect model' },
    { toolCalls: 1, currentTool: 'Inspect model' },
    { toolCalls: 1 },
  ])
})

test('reports the peer default, legacy model or unknown without a requested model', async () => {
  const current = await observe({ configOptions: [{ id: 'vendor', category: 'model', currentValue: 'peer-default' }] })
  assert.deepEqual(current.snapshots, [{ toolCalls: 0, model: 'peer-default' }])
  const legacy = await observe({ models: { currentModelId: 'legacy' } })
  assert.deepEqual(legacy.snapshots, [{ toolCalls: 0, model: 'legacy' }])
  assert.deepEqual((await observe({})).snapshots, [{ toolCalls: 0 }])
  const invalid = await observe({ configOptions: [{ id: 'model', currentValue: 42 }] })
  assert.deepEqual(invalid.snapshots, [{ toolCalls: 0 }])
})

test('publishes only a waiting flag until the last permission is answered, withdrawn or abandoned', async () => {
  const options = [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }]
  const answer = deferred<string>()
  const { snapshots } = await observe({ async onPrompt(_params, api) {
    const first = api.requestPermission({ options, title: 'private details' }, 1)
    const second = api.requestPermission({ options, title: 'review' }, 2)
    await Promise.resolve()
    api.cancelRequest(1)
    await first
    api.update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Building' })
    answer.resolve('allow')
    await second
    const third = api.requestPermission({ options }, 3)
    await Promise.resolve()
    api.cancelRequest(3)
    await third
    void api.requestPermission({ options }, 4)
    await Promise.resolve()
    return 'end_turn'
  } }, {
    permission: 'ask',
    onPermission: entry => entry.title === 'review' ? answer.promise : new Promise(() => {}),
  })
  assert.deepEqual(snapshots, [
    { toolCalls: 0 },
    { toolCalls: 0, awaitingApproval: true },
    { toolCalls: 1, currentTool: 'Building', awaitingApproval: true },
    { toolCalls: 1, currentTool: 'Building' },
    { toolCalls: 1, currentTool: 'Building', awaitingApproval: true },
    { toolCalls: 1, currentTool: 'Building' },
    { toolCalls: 1, currentTool: 'Building', awaitingApproval: true },
    { toolCalls: 1 },
  ])
})

test('counts tool IDs once and falls back to the latest unfinished call after partial updates', async () => {
  const { snapshots, result } = await observe({ onPrompt(_params, api) {
    const update = (toolCallId: string, fields: Record<string, unknown>) => {
      api.update({ sessionUpdate: 'tool_call_update', toolCallId, ...fields })
    }
    const message = (text: string) => api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    message('prelude')
    update('A', { title: '\u001b[32mRead\t\nfile\u001b[0m', status: 'in_progress', rawInput: 'private arguments' })
    api.update({ sessionUpdate: 'tool_call', toolCallId: 'A', title: 'Read file' })
    api.update({ sessionUpdate: 'tool_call', toolCallId: 'B', title: 'Fetch', status: 'pending' })
    update('A', { title: 'Read second page' })
    update('B', { status: 'in_progress', rawOutput: 'private output' })
    api.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } })
    message('final ')
    update('B', { status: 'failed' })
    update('B', { title: 'Late duplicate' })
    update('A', { status: 'completed' })
    message('answer')
    return 'end_turn'
  } })
  assert.deepEqual(snapshots, [
    { toolCalls: 0 },
    { toolCalls: 1, currentTool: 'Read file' },
    { toolCalls: 2, currentTool: 'Fetch' },
    { toolCalls: 2, currentTool: 'Read second page' },
    { toolCalls: 2 },
  ])
  assert.deepEqual(result, { stopReason: 'completed', output: [{ type: 'text', text: 'final answer' }] })
})

test('a tool that finished behind a newer one cannot reappear when the newer tool finishes', async () => {
  const { snapshots } = await observe({ onPrompt(_params, api) {
    for (const toolCallId of ['oldest', 'middle', 'newest']) {
      api.update({ sessionUpdate: 'tool_call', toolCallId, title: toolCallId })
    }
    for (const toolCallId of ['middle', 'newest', 'oldest']) {
      api.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' })
    }
    return 'end_turn'
  } })
  assert.deepEqual(snapshots.map(activity => activity.currentTool), [undefined, 'oldest', 'middle', 'newest', 'oldest', undefined])
})

test('bounds titles and counts anonymous starts without guessing their completion', async () => {
  const prefix = 'x'.repeat(119)
  const { snapshots, result } = await observe({ onPrompt(_params, api) {
    api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'done', status: 'completed', title: 'Already done' })
    api.update({ sessionUpdate: 'tool_call', toolCallId: 'done', title: 'Late duplicate' })
    api.update({ sessionUpdate: 'tool_call', toolCallId: 'open', title: '\u202e' + prefix + '🙂extra' })
    api.update({ sessionUpdate: 'tool_call', title: 'Anonymous' })
    api.update({ sessionUpdate: 'tool_call_update', status: 'completed' })
    return 'refusal'
  } })
  assert.deepEqual(snapshots, [
    { toolCalls: 0 }, { toolCalls: 1 }, { toolCalls: 2, currentTool: `${prefix}…` },
    { toolCalls: 3, currentTool: `${prefix}…` }, { toolCalls: 3 },
  ])
  assert.match(result.diagnostic ?? '', /3 tool call\(s\) observed/u)
})

test('synchronous and asynchronous observer failures do not interrupt ACP', async () => {
  let calls = 0
  const { result } = await observe({ onPrompt(_params, api) {
    api.update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Read input' })
    api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } })
    return 'end_turn'
  } }, { onActivity() {
    if (++calls === 1) throw new Error('synchronous failure')
    return Promise.reject(new Error('asynchronous failure'))
  } })
  assert.equal(calls, 3)
  assert.deepEqual(result, { stopReason: 'completed', output: [{ type: 'text', text: 'reply' }] })
})
