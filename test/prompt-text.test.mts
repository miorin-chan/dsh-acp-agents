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

for (const { name, chunks, expected } of [
  { name: 'retains an astral character in the final slot', chunks: ['1234567🙂'], expected: '1234567🙂' },
  { name: 'counts omitted code points in a single chunk', chunks: ['1234567🙂中🚀'], expected: '1234567🙂\n[truncated 2 characters]' },
  { name: 'joins a surrogate pair split across updates at the limit', chunks: ['1234567\uD83D', '', '\uDE42Z'], expected: '1234567🙂\n[truncated 1 characters]' },
  { name: 'counts a split pair only once after the limit', chunks: ['12345678\uD83D', '\uDE42🚀'], expected: '12345678\n[truncated 2 characters]' },
  { name: 'counts astral characters across several updates', chunks: ['🙂🙂🙂🙂', '🙂🙂🙂🙂', '🙂'], expected: '🙂🙂🙂🙂🙂🙂🙂🙂\n[truncated 1 characters]' },
]) {
  test(name, async t => {
    const result = await promptResult(t, { onPrompt(_params, api) {
      for (const chunk of chunks) text(api, chunk)
      return 'end_turn'
    } })
    assert.deepEqual(result.output, [{ type: 'text', text: expected }])
  })
}

test('a message boundary gives the next message its own code point budget', async t => {
  const result = await promptResult(t, { onPrompt(_params, api) {
    text(api, '1234567\uD83D')
    api.update({ sessionUpdate: 'tool_call', toolCallId: 'read' })
    text(api, '\uDE42🙂🙂🙂🙂🙂🙂🙂Z')
    return 'end_turn'
  } })
  assert.deepEqual(result.output, [{ type: 'text', text: '�🙂🙂🙂🙂🙂🙂🙂\n[truncated 1 characters]' }])
})

test('an empty prompt response does not return session setup text', async t => {
  const result = await promptResult(t, {
    afterConfigResponse(api) { text(api, 'setup history') },
  })
  assert.equal(result.stopReason, 'completed')
  assert.deepEqual(result.output, [])
  assert.equal(result.diagnostic, undefined)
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
