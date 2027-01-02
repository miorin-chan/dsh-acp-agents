import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createFakeAcp, type FakeAgentApi, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { startAcpRun } from '../lib/acp.js'
import { contentBlockText } from '../lib/acp-client.js'

function text(api: FakeAgentApi, value: string): void {
  api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
}

async function promptResult(
  t: TestContext,
  options: FakeAgentOptions,
  signal = new AbortController().signal,
  maxOutputChars = 8,
) {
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
    maxOutputChars,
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

test('contentBlockText renders ACP v1 ContentBlocks and rejects invalid blocks', () => {
  assert.equal(contentBlockText({ type: 'text', text: 'hello' }), 'hello')
  assert.equal(
    contentBlockText({ type: 'resource', resource: { uri: 'file:///a.ts', text: 'const x = 1' } }),
    '[Resource: file:///a.ts]\nconst x = 1',
  )
  assert.equal(
    contentBlockText({ type: 'resource', resource: { uri: 'file:///empty.ts', text: '' } }),
    '[Resource: file:///empty.ts]',
  )
  assert.equal(contentBlockText({ type: 'resource', resource: { text: 'inline' } }), 'inline')
  assert.equal(
    contentBlockText({ type: 'resource', resource: { uri: 'file:///doc.pdf', mimeType: 'application/pdf', blob: 'AAAA' } }),
    '[Embedded resource: file:///doc.pdf (application/pdf)]',
  )
  assert.equal(
    contentBlockText({ type: 'resource', resource: { blob: 'AAAA' } }),
    '[Embedded resource: blob]',
  )
  assert.equal(
    contentBlockText({ type: 'resource_link', uri: 'file:///b.ts', title: 'B file', name: 'b.ts' }),
    '[Resource: B file](file:///b.ts)',
  )
  assert.equal(
    contentBlockText({ type: 'resource_link', uri: 'file:///b.ts', name: 'b.ts' }),
    '[Resource: b.ts](file:///b.ts)',
  )
  assert.equal(
    contentBlockText({ type: 'resource_link', uri: 'file:///b.ts', title: 'file:///b.ts' }),
    '[Resource: file:///b.ts]',
  )
  assert.equal(contentBlockText({ type: 'image', mimeType: 'image/png', uri: 'https://x/y.png' }), '[Image: image/png (https://x/y.png)]')
  assert.equal(contentBlockText({ type: 'image' }), '[Image]')
  assert.equal(contentBlockText({ type: 'audio', mimeType: 'audio/wav' }), '[Audio: audio/wav]')
  assert.equal(contentBlockText({ type: 'audio' }), '[Audio]')
  assert.equal(contentBlockText({ text: 'bare' }), undefined)
  assert.equal(contentBlockText({ text: 'bare' }, true), 'bare')
  assert.equal(contentBlockText({ type: 'resource_link', uri: '  ' }), undefined)
  assert.equal(contentBlockText({ type: 'resource', resource: {} }), undefined)
  assert.equal(contentBlockText({ type: 'unknown', text: 'x' }), undefined)
  assert.equal(contentBlockText('not-an-object'), undefined)
  assert.equal(contentBlockText(null), undefined)
})

test('one-shot delegation renders non-text ContentBlocks received in agent_message_chunk', async t => {
  const result = await promptResult(t, {
    onPrompt(_params, api) {
      api.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'resource_link', uri: 'file:///a.ts', title: 'a.ts' },
      })
      api.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' ' } })
      api.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', mimeType: 'image/png' },
      })
      return 'end_turn'
    },
  }, new AbortController().signal, 100)
  assert.equal(result.stopReason, 'completed')
  assert.deepEqual(result.output, [{ type: 'text', text: '[Resource: a.ts](file:///a.ts) [Image: image/png]' }])
})
