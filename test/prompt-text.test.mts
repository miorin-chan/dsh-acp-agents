import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createFakeAcp, type FakeAgentApi, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { startAcpRun } from '../lib/acp.js'

function text(api: FakeAgentApi, value: string): void {
  api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
}

async function promptResult(t: TestContext, options: FakeAgentOptions, signal = new AbortController().signal) {
  const fake = createFakeAcp(options)
  const run = await startAcpRun({
    cwd: '/tmp/acp-workspace',
    prompt: [{ type: 'text', text: 'do the task' }],
    parent: { id: 'parent' } as never,
    signal,
  }, {
    command: 'fake-acp',
    args: [],
    env: {},
    sessionOptions: {},
    permission: 'reject',
    maxOutputChars: 8,
    disposeEofGraceMs: 50,
    disposeGraceMs: 50,
    spawn: fake.spawn,
  })
  t.after(() => run.dispose())
  return run.result
}

test('an empty prompt response does not return session setup text', async t => {
  const result = await promptResult(t, {
    afterConfigResponse(api) { text(api, 'setup history') },
  })
  assert.equal(result.stopReason, 'completed')
  assert.deepEqual(result.output, [])
})

test('only chunks from the current prompt consume its output budget', async t => {
  const result = await promptResult(t, {
    afterConfigResponse(api) { text(api, 'setup history') },
    onPrompt(_params, api) {
      text(api, 'answer')
      return 'end_turn'
    },
  })
  assert.deepEqual(result.output, [{ type: 'text', text: 'answer' }])
})

for (const [stopReason, expected] of [
  ['end_turn', 'completed'],
  ['refusal', 'refusal'],
  ['cancelled', 'aborted'],
  ['rpc_error', 'error'],
]) {
  test(`a ${stopReason} response closes text collection before the next notification`, async t => {
    const result = await promptResult(t, {
      onPrompt(_params, api) {
        text(api, 'answer')
        if (stopReason === 'rpc_error') throw new Error('agent error')
        return stopReason
      },
      afterPromptResponse(api) { text(api, 'late') },
    })
    assert.equal(result.stopReason, expected)
    assert.deepEqual(result.output, [{ type: 'text', text: 'answer' }])
    if (stopReason === 'rpc_error') assert.match(result.diagnostic ?? '', /code -32603/u)
  })
}

test('local cancellation preserves the partial text received before abort', async t => {
  const controller = new AbortController()
  const result = await promptResult(t, {
    onPrompt(_params, api) {
      text(api, 'partial')
      controller.abort()
      text(api, 'late')
      return 'cancelled'
    },
  }, controller.signal)
  assert.equal(result.stopReason, 'aborted')
  assert.deepEqual(result.output, [{ type: 'text', text: 'partial' }])
})

test('an update for each new tool starts a fresh anonymous answer, later updates preserve its chunks', async t => {
  const result = await promptResult(t, {
    afterConfigResponse(api) {
      api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'pending' })
    },
    onPrompt(_params, api) {
      text(api, 'Checking files')
      api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'in_progress' })
      text(api, 'Reading more')
      api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'search', status: 'completed' })
      text(api, 'FI')
      api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' })
      api.update({ sessionUpdate: 'tool_call_update', toolCallId: 'search', title: 'Search complete' })
      text(api, 'NAL')
      return 'end_turn'
    },
  })
  assert.equal(result.stopReason, 'completed')
  assert.deepEqual(result.output, [{ type: 'text', text: 'FINAL' }])
})
