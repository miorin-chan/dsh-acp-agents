import assert from 'node:assert/strict'
import test from 'node:test'
import { UnsentRecovery } from '../src/client/session-unsent.ts'

const source = { id: 'source', workspaceId: 'alpha', takeover: { operationId: 'op', phase: 'pending' } }
const snapshot = (record = source) => ({ state: { conversations: [record] }, unsent: {}, drafts: {}, queues: {} })

function withStorage(t: test.TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const data = new Map<string, string>()
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    setItem: data.set.bind(data), getItem: data.get.bind(data), removeItem: data.delete.bind(data),
  } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  })
  return data
}

test('only frozen drafts and detached follow-ups survive reload as unsent text for the same operation', t => {
  const data = withStorage(t)
  const first = new UnsentRecovery()
  const pending = { ...snapshot(), drafts: { source: 'first', normal: 'not frozen' }, unsent: { source: ['second', 'second'] } }
  first.reconcile({ ...snapshot({ ...source, takeover: undefined }), drafts: pending.drafts })
  assert.equal(data.size, 0)
  assert.equal(first.reconcile(pending), pending)
  assert.deepEqual([...data.values()], ['["first","second","second"]'])
  const after = new UnsentRecovery()
  const restored = after.reconcile(snapshot({ ...source, takeover: { operationId: 'op', phase: 'complete' } }))
  assert.deepEqual(restored.unsent, { source: ['first', 'second', 'second'] })
  assert.deepEqual(restored.queues, {})
  assert.deepEqual(restored.drafts, {})
  assert.deepEqual(after.reconcile({ ...restored, state: snapshot().state }).unsent, restored.unsent)
  for (const change of [{ workspaceId: 'beta' }, { id: 'other' }, { takeover: { ...source.takeover, operationId: 'later' } }]) {
    assert.deepEqual(new UnsentRecovery().reconcile(snapshot({ ...source, ...change })).unsent, {})
  }
  const cancelled = new UnsentRecovery().reconcile(snapshot({ ...source, takeover: undefined, ownerToken: 'op' }))
  assert.deepEqual(cancelled.unsent, restored.unsent)
  assert.deepEqual(cancelled.queues, {})
})

test('a missed takeover and cancellation saves detached follow-ups but no normal draft', t => {
  const data = withStorage(t)
  const resumed = snapshot({ ...source, takeover: undefined, ownerToken: 'op' })
  new UnsentRecovery().reconcile({ ...resumed, drafts: { source: 'editable' }, unsent: { source: ['paused'] } })
  assert.deepEqual([...data.values()], ['["paused"]'])
  const after = new UnsentRecovery().reconcile(resumed)
  assert.deepEqual(after.unsent, { source: ['paused'] })
  assert.deepEqual(after.queues, {})
})

test('a late send rejection updates the frozen list and rollback releases the draft for editing', t => {
  const data = withStorage(t)
  const tab = new UnsentRecovery()
  const input = { ...snapshot(), drafts: { source: 'draft' } }
  tab.reconcile(input)
  const rejected = { ...input, unsent: { source: ['late'] } }
  tab.reconcile(rejected)
  assert.deepEqual([...data.values()], ['["draft","late"]'])
  const resumed = snapshot({ ...source, takeover: undefined, ownerToken: 'op' })
  tab.reconcile({ ...rejected, state: resumed.state })
  assert.deepEqual(new UnsentRecovery().reconcile(resumed).unsent, rejected.unsent)
  tab.reconcile(resumed)
  assert.equal(data.size, 0)
})

test('blocked or invalid tab storage cannot replace the in-memory conversation or queue messages', t => {
  const data = withStorage(t)
  const input = { ...snapshot(), drafts: { source: 'private' } }
  new UnsentRecovery().reconcile(input)
  for (const value of ['[', '[false]', '{"source":"message"}']) {
    data.set([...data.keys()][0], value)
    const fresh = snapshot()
    assert.equal(new UnsentRecovery().reconcile(fresh), fresh)
  }
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new Error('blocked') } })
  assert.equal(new UnsentRecovery().reconcile(input), input)
})
