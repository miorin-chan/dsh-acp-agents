import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeConfig } from '../lib/config.js'
import { canDelegate, createTool, delegationDepth } from '../lib/tool.js'

interface RecordedCall {
  readonly provider?: unknown
  readonly label?: unknown
  readonly delivery?: unknown
  readonly signal?: unknown
  readonly agentOptions?: unknown
}

type Tool = {
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>
  output: { render: (args: unknown, value: unknown) => { type: string, text?: string }[] }
}

function config(overrides: Record<string, unknown> = {}) {
  return normalizeConfig({
    profiles: [{ id: 'codex', command: 'npx', args: ['-y', 'codex-acp'], label: 'Codex' }],
    timeoutMs: 60_000,
    ...overrides,
  })
}

function fakeContext(options: {
  readonly result?: Record<string, unknown>
  readonly startError?: Error
  readonly name?: string
} = {}) {
  const calls: RecordedCall[] = []
  let disposed = 0
  const result = {
    output: [{ type: 'text', text: 'answer' }],
    stopReason: 'completed',
    ...options.result,
  }
  const ctx = {
    logger: { warn() {} },
    subagents: {
      async startActivation(request: RecordedCall) {
        if (options.startError !== undefined) throw options.startError
        calls.push(request)
        return {
          childId: 'child-1',
          name: options.name ?? 'agent-1',
          result: Promise.resolve(result),
          async dispose() { disposed += 1 },
        }
      },
    },
  }
  return { ctx, calls, disposed: () => disposed }
}

function tool(ctx: unknown, settings = config()): Tool {
  return createTool(ctx as never, settings) as unknown as Tool
}

const exec = { agent: { session: { header: {} } }, signal: new AbortController().signal }

test('starts the child in the background by default and returns the name', async () => {
  const { ctx, calls, disposed } = fakeContext()
  const value = await tool(ctx).execute({ profile: 'codex', prompt: 'review this' }, exec)
  assert.equal(value.state, 'started')
  assert.equal(value.name, 'agent-1')
  assert.equal(value.profile, 'codex')
  assert.equal(calls[0]?.provider, 'acp:codex')
  assert.equal(calls[0]?.label, 'ACP Codex')
  assert.equal(calls[0]?.delivery, 'parent')
  assert.notEqual(calls[0]?.signal, exec.signal)
  assert.equal(disposed(), 0)
})

test('waits for the answer inline when wait is true', async () => {
  const { ctx, calls, disposed } = fakeContext()
  const value = await tool(ctx).execute({ profile: 'codex', prompt: 'review this', wait: true }, exec)
  assert.equal(value.state, 'completed')
  assert.equal(value.text, 'answer')
  assert.equal(value.stopReason, 'completed')
  assert.equal(calls[0]?.delivery, 'caller')
  assert.equal(disposed(), 1)
})

test('reports a failed wait with the diagnostic and partial text', async () => {
  const { ctx } = fakeContext({
    result: {
      output: [{ type: 'text', text: 'half an answer' }],
      stopReason: 'error',
      diagnostic: 'ACP prompt failed (code -32000)',
    },
  })
  await assert.rejects(
    () => tool(ctx).execute({ profile: 'codex', prompt: 'review', wait: true }, exec),
    /did not complete \(error\).*code -32000.*half an answer/su,
  )
})

test('rejects a start failure with the profile id', async () => {
  const { ctx } = fakeContext({ startError: new Error('command not found') })
  await assert.rejects(
    () => tool(ctx).execute({ profile: 'codex', prompt: 'review' }, exec),
    /ACP codex could not start: command not found/u,
  )
})

test('rejects a call deeper than the configured maxDepth', async () => {
  const { ctx, calls } = fakeContext()
  const agent = { session: { header: { origin: 'subagent', delegationDepth: 1 } } }
  await assert.rejects(
    () => tool(ctx).execute({ profile: 'codex', prompt: 'review' }, { agent, signal: exec.signal }),
    /delegation depth 1; maxDepth is 1/u,
  )
  assert.equal(calls.length, 0)
})

test('reads the delegation depth from the header and the runtime option', () => {
  assert.equal(delegationDepth(undefined), 0)
  assert.equal(delegationDepth({} as never), 0)
  assert.equal(delegationDepth({ session: { header: { delegationDepth: 2 } } } as never), 2)
  assert.equal(
    delegationDepth({ session: { header: { delegationDepth: 1 } }, options: { subagentDepth: 3 } } as never),
    3,
  )
  assert.equal(delegationDepth({ session: { header: { delegationDepth: '1' } } } as never), 0)
  assert.equal(canDelegate(undefined, 1), true)
  assert.equal(canDelegate(undefined, 0), false)
  assert.equal(canDelegate({ session: { header: { delegationDepth: 1 } } } as never, 1), false)
  assert.equal(canDelegate({ session: { header: { delegationDepth: 1 } } } as never, 2), true)
})

test('renders the start notice instead of an empty answer', () => {
  const { ctx } = fakeContext()
  const rendered = tool(ctx).output.render({}, { profile: 'codex', state: 'started', name: 'agent-1' })
  assert.match(rendered[0]?.text ?? '', /Started ACP codex as agent-1/u)
})
