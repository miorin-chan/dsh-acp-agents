import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import type { FakeAgentApi } from '../fixtures/fake-agent.mts'
import { makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import { SESSION_API_PREFIX } from '../lib/dsh/sessions/routes.js'
import { actionSchema, conversationDomain } from '../lib/dsh/sessions/schema.js'

const agent = { sessionId: 'original', sessionCapabilities: { resume: true, delete: true }, promptCapabilities: { image: true } }
const file = { type: 'image', name: 'photo.png', mediaType: 'image/png', data: 'aW1hZ2U=' } as const

function enqueue(id: string, text: string) {
  return { action: 'enqueue', id, text, itemId: randomUUID(), profileId: 'codex', remoteId: 'original' } as const
}

async function running(t: TestContext, steering = false) {
  const first = Promise.withResolvers<string>()
  let peer: FakeAgentApi | undefined
  const received: Record<string, unknown>[] = []
  const h = makeHarness(t, {
    ...agent, steering,
    onPrompt(params, api) {
      peer = api
      received.push(params)
      return received.length === 1 ? first.promise : 'end_turn'
    },
  })
  await h.ready
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Original' })
  assert.ok(id)
  await waitUntil(() => received.length === 1)
  const rows = () => h.manager.conversation(id)?.queuedPrompts ?? []
  const post = (request: unknown) => {
    const path = `${SESSION_API_PREFIX}/action`
    return h.routes.get(path)!.fetch(new Request(`https://example.invalid${path}`, { method: 'POST', body: JSON.stringify(request), headers: { 'Content-Type': 'application/json' } }))
  }
  assert.ok(peer)
  return { ...h, id, received, first, rows, post, peer }
}

test('the host accepts each queued item durably and drains FIFO without a connected browser', async t => {
  const h = await running(t)
  const one = { ...enqueue(h.id, 'Private follow-up'), attachments: [file] }
  assert.equal((await h.post(one)).status, 200)
  assert.equal((await h.post(one)).status, 200)
  assert.equal((await h.post({ ...one, text: 'Different' })).status, 409)
  assert.equal((await h.post({ ...one, remoteId: 'another' })).status, 409)
  await h.manager.act(enqueue(h.id, 'Last'))
  assert.equal(h.rows().length, 2)
  assert.deepEqual(h.rows()[0]!.attachmentNames, ['photo.png'])
  assert.ok(!JSON.stringify(h.manager.state()).includes('Private follow-up'))
  assert.equal(h.manager.createCompanionService().getConversation(h.id)?.queuedPrompts, undefined)
  assert.ok(!JSON.stringify(h.rows()).includes(file.data))
  assert.ok(!JSON.stringify(h.domains.get(conversationDomain.name)!.tables.conversations).includes('Private follow-up'))
  assert.equal(h.received.length, 1)
  h.first.resolve('end_turn')
  await waitUntil(() => h.received.length === 3 && h.rows().length === 0)
  assert.deepEqual(h.received.map(p => (p.prompt as { text?: string }[]).find(b => b.text)?.text), ['Original', 'Private follow-up', 'Last'])
  assert.ok(JSON.stringify(h.received[1]).includes(file.data))
  assert.ok(h.received.every(p => p.sessionId === 'original'))
  assert.deepEqual(Object.keys(h.domains.get(conversationDomain.name)!.tables.queued_prompts!), [])
})

test('invalid or uncommitted follow-ups never reach the agent', async t => {
  const h = await running(t)
  const request = enqueue(h.id, 'Keep the draft')
  for (const invalid of [{ text: ' ' }, { attachments: [{ ...file, data: 'bad data' }] }, { itemId: 'q-1' }]) {
    assert.equal(actionSchema.safeParse({ ...request, ...invalid }).success, false)
  }
  for (const changed of [{ profileId: 'other' }, { remoteId: 'other' }]) {
    assert.equal((await h.post({ ...request, ...changed })).status, 409)
  }
  h.faults.refusePut = true
  const reply = await h.post(request)
  assert.equal(reply.status, 409)
  assert.equal((await reply.json()).error.code, 'queue-storage')
  h.faults.refusePut = false
  h.first.resolve('end_turn')
  await waitUntil(() => h.manager.conversation(h.id)?.status === 'idle')
  assert.equal(h.rows().length, 0)
  assert.equal(h.received.length, 1)
})

test('a persisted startup placeholder is not enough to acknowledge work for a known remote recipient', async t => {
  const first = Promise.withResolvers<string>()
  const h = makeHarness(t, { ...agent, onPrompt: () => first.promise })
  await h.ready
  h.faults.beforePut = (table, _, value) => {
    if (table === 'conversations' && (value as { acpSessionId?: string }).acpSessionId) throw Error('binding write failed')
  }
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Original' })
  assert.ok(id)
  await waitUntil(() => h.acps.some(a => a.recorded.some(r => r.method === 'session/prompt')))
  const binding = () => h.domains.get(conversationDomain.name)!.tables.conversations![id] as { acpSessionId?: string }
  assert.equal(binding().acpSessionId, undefined)
  const request = enqueue(id, 'Save with recipient')
  await assert.rejects(h.manager.act(request), /save the ACP queue/i)
  assert.equal(h.manager.conversation(id)?.queue, undefined)
  delete h.faults.beforePut
  await h.manager.act(request)
  assert.equal(binding().acpSessionId, 'original')
  assert.equal(h.manager.conversation(id)?.queue?.count, 1)
  first.resolve('cancelled')
})

for (const reason of ['cancelled', 'refusal', 'max_tokens', 'max_turn_requests']) {
  test(`another window cannot implicitly advance a queue after ${reason}`, async t => {
    const h = await running(t)
    const item = enqueue(h.id, 'Keep')
    await h.manager.act(item)
    h.first.resolve(reason)
    await waitUntil(() => h.manager.conversation(h.id)?.status === 'idle')
    assert.equal(h.received.length, 1)
    assert.equal(h.rows()[0]?.id, item.itemId)
  })
}

test('empty or stale edits cannot remove a row and concurrent sends use the reviewed version once', async t => {
  const h = await running(t)
  const item = enqueue(h.id, 'Keep')
  await h.manager.act(item)
  const target = { id: h.id, itemId: item.itemId, version: 0 }
  const previousRevision = h.manager.conversation(h.id)!.queue!.revision
  await assert.rejects(h.manager.act({ ...target, action: 'queue_edit', text: '  ' }), /empty/i)
  assert.equal(h.rows()[0]?.text, 'Keep')
  await h.manager.act({ ...target, action: 'queue_edit', text: 'Edited' })
  const stale = await h.post({ ...target, action: 'queue_remove' })
  assert.equal((await stale.json()).error.code, 'queue-changed')
  await assert.rejects(h.manager.act({ action: 'release', id: h.id, force: true, confirmedDeleteId: 'original', confirmedQueue: previousRevision }), /queue changed/i)
  assert.equal(h.manager.isRunning(h.id), true)
  h.first.resolve('cancelled')
  await waitUntil(() => h.manager.conversation(h.id)?.status === 'idle')
  const send = { ...target, action: 'queue_send', mode: 'prompt', version: 1 } as const
  const results = await Promise.allSettled([h.manager.act(send), h.manager.act(send)])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  await waitUntil(() => h.received.length === 2)
  assert.deepEqual(h.received[1]?.prompt, [{ type: 'text', text: 'Edited' }])
})

test('a stale send or unsupported steer cannot mark an unsent follow-up as delivered or uncertain', async t => {
  const h = await running(t)
  const item = enqueue(h.id, 'Still pending')
  await h.manager.act(item)
  const pending = h.rows()
  for (const mode of ['prompt', 'steer']) {
    const result = await h.post({ action: 'queue_send', mode, id: h.id, itemId: item.itemId, version: 0 })
    assert.equal(result.status, 409)
    assert.equal((await result.json()).error.code, 'queue-changed')
    assert.deepEqual(h.rows(), pending)
  }
  h.first.resolve('end_turn')
  await waitUntil(() => h.received.length === 2 && h.rows().length === 0)
})

test('a normal settlement waits for an in-progress enqueue before advancing once', async t => {
  const h = await running(t)
  const gate = Promise.withResolvers<void>()
  let saving = false
  h.faults.beforePut = table => {
    if (table !== 'queued_prompts') return
    saving = true
    return gate.promise
  }
  const admission = h.manager.act(enqueue(h.id, 'Saved late'))
  try {
    await waitUntil(() => saving)
    h.first.resolve('end_turn')
    await waitUntil(() => h.manager.conversation(h.id)?.status === 'idle')
    assert.deepEqual(h.rows(), [])
    assert.equal(h.received.length, 1)
  } finally { gate.resolve() }
  await admission
  await waitUntil(() => h.rows().length === 0 && h.manager.conversation(h.id)?.status === 'idle')
  assert.equal(h.received.length, 2)
  assert.deepEqual(h.received[1]?.prompt, [{ type: 'text', text: 'Saved late' }])
})

test('archiving during a delayed dispatch claim cannot restart the agent or send the row', async t => {
  const h = await running(t)
  await h.manager.act(enqueue(h.id, 'Wait for me'))
  const gate = Promise.withResolvers<void>()
  let claiming = false
  h.faults.beforePut = table => {
    if (table !== 'queued_prompts') return
    claiming = true
    return gate.promise
  }
  h.first.resolve('end_turn')
  let archive: Promise<void>
  try {
    await waitUntil(() => claiming)
    archive = h.manager.stopForArchive(h.id)
    await waitUntil(() => !h.manager.conversation(h.id)?.live)
  } finally { gate.resolve() }
  await archive
  await waitUntil(() => h.rows()[0]?.state === 'review')
  assert.equal(h.rows()[0]?.text, 'Wait for me')
  assert.equal(h.received.length, 1)
  assert.equal(h.acps.length, 1)
  assert.equal(h.manager.conversation(h.id)?.live, false)
})

test('a push from the connected agent opens a distinct wake turn and drains queued work on completion', async t => {
  const h = await running(t, true)
  h.first.resolve('end_turn')
  await waitUntil(() => h.manager.conversation(h.id)?.status === 'idle')
  assert.equal(h.manager.conversation(h.id)?.canSteer, true)
  h.peer.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Background' }, _meta: { summary: 'Check' } })
  await waitUntil(() => h.manager.conversation(h.id)?.status === 'running')
  assert.equal(h.manager.conversation(h.id)?.canSteer, false)
  await h.manager.act(enqueue(h.id, 'Live'))
  h.peer.notify('session/autonomous_end', { stopReason: 'end_turn' })
  await waitUntil(() => h.received.length === 2 && !h.rows().length && h.manager.conversation(h.id)?.status === 'idle')
  assert.equal(h.manager.conversation(h.id)?.canSteer, true)
  assert.deepEqual(h.received[1]?.prompt, [{ type: 'text', text: 'Live' }])
  const messages = h.native.stored.get(h.id)!.events.filter(event => event.type === 'user/message')
  assert.equal(messages.length, 3)
  assert.deepEqual(messages[1]!.data.source?.acpWake, { source: 'acp:autonomous', summary: 'Check' })
})

test('storage failure while claiming a row leaves it unsent, visible and explicitly retriable', async t => {
  const h = await running(t)
  const item = enqueue(h.id, 'Keep')
  await h.manager.act(item)
  h.faults.beforePut = table => { if (table === 'queued_prompts') throw new Error('storage full') }
  h.first.resolve('end_turn')
  await waitUntil(() => !!h.manager.conversation(h.id)?.lastError)
  assert.equal(h.rows()[0]?.state, 'blocked')
  assert.equal(h.received.length, 1)
  delete h.faults.beforePut
  await h.manager.act({ action: 'queue_send', id: h.id, itemId: item.itemId, version: 0, mode: 'prompt' })
  await waitUntil(() => h.received.length === 2)
  assert.deepEqual(h.rows(), [])
})

test('a removal failure after delivery keeps the row for review and stops the next queued prompt', async t => {
  const h = await running(t)
  const item = enqueue(h.id, 'Sent once')
  await h.manager.act(item)
  await h.manager.act(enqueue(h.id, 'Wait behind it'))
  h.faults.beforeDelete = (table, key) => {
    if (table === 'queued_prompts' && key === item.itemId) throw new Error('cannot remove record')
  }
  h.first.resolve('end_turn')
  await waitUntil(() => h.rows()[0]?.state === 'review' && h.manager.conversation(h.id)?.status === 'idle')
  assert.deepEqual(h.rows().map(row => row.state), ['review', 'pending'])
  assert.deepEqual(h.received[1]?.prompt, [{ type: 'text', text: 'Sent once' }])
  delete h.faults.beforeDelete
  await h.manager.act({ action: 'queue_remove', id: h.id, itemId: item.itemId, version: h.rows()[0]!.version })
  assert.equal(h.rows()[0]?.text, 'Wait behind it')
  assert.equal(h.received.length, 2)
})

test('a restart between dispatch and removal requires review, even after a later successful prompt', async t => {
  const h = await running(t)
  const item = enqueue(h.id, 'In flight')
  await h.manager.act(item)
  let interrupted: typeof h.domains | undefined
  h.faults.beforePut = (table, _, value) => {
    if (table === 'conversations' && (value as { status: string }).status === 'running' && h.rows()[0]?.state === 'sending') {
      interrupted = structuredClone(h.domains)
    }
  }
  h.first.resolve('end_turn')
  await waitUntil(() => h.received.length === 2 && !h.rows().length && h.manager.conversation(h.id)?.status === 'idle')
  assert.ok(interrupted)
  await h.manager.dispose()
  const restored = makeHarness(t, agent, {}, {}, interrupted)
  restored.native.stored.set(h.id, h.native.stored.get(h.id)!)
  await restored.ready
  const row = () => restored.manager.conversation(h.id)?.queuedPrompts?.[0]
  assert.equal(row()?.state, 'review')
  assert.equal(restored.acps.length, 0)
  await restored.manager.act({ action: 'prompt', id: h.id, text: 'New prompt' })
  await waitUntil(() => restored.manager.conversation(h.id)?.status === 'idle')
  const prompts = () => restored.acps.flatMap(a => a.recorded).filter(r => r.method === 'session/prompt')
  assert.equal(prompts().length, 1)
  assert.equal(row()?.state, 'review')
  const retry = { action: 'queue_send', id: h.id, itemId: item.itemId, version: row()!.version } as const
  await assert.rejects(restored.manager.act({ ...retry, mode: 'steer' }), /review/i)
  await restored.manager.act({ ...retry, mode: 'prompt' })
  await waitUntil(() => prompts().length === 2)
  assert.equal(row(), undefined)
  assert.match(JSON.stringify(prompts()[1]), /In flight/)
})

test('a pending follow-up steered once is not sent again when the original turn settles', async t => {
  const first = Promise.withResolvers<string>()
  const h = makeHarness(t, { ...agent, steering: true, onPrompt: () => first.promise, onSteer: () => ({ outcome: 'injected' }) })
  await h.ready
  const id = await h.manager.act({ action: 'create', profileId: 'codex', cwd: process.cwd(), initialPrompt: 'Start' })
  assert.ok(id)
  await waitUntil(() => h.manager.isRunning(id) && !!h.manager.conversation(id)?.canSteer)
  const item = enqueue(id, 'Steer')
  await h.manager.act(item)
  await h.manager.act({ action: 'queue_send', mode: 'steer', id, itemId: item.itemId, version: 0 })
  first.resolve('end_turn')
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.queue, undefined)
  assert.equal(h.acps[0]!.recorded.filter(r => r.method === 'session/prompt').length, 1)
  assert.equal(h.acps[0]!.recorded.filter(r => r.method === '_session/steering').length, 1)
})

test('a failed force handoff preserves the approved queue and its attachment until a successful retry', async t => {
  const h = await running(t)
  const item = { ...enqueue(h.id, 'Keep until committed'), attachments: [file] }
  await h.manager.act(item)
  const saved = () => h.domains.get(conversationDomain.name)!.tables.queued_prompts![item.itemId]
  const deletes = () => h.acps.flatMap(a => a.recorded).filter(r => r.method === 'session/delete')
  const before = structuredClone(saved())
  const pending = h.rows()
  const request = { action: 'release', id: h.id, force: true, confirmedDeleteId: 'original', confirmedQueue: h.manager.conversation(h.id)!.queue!.revision }
  h.faults.beforePut = (table, _, value) => {
    if (table === 'conversations' && (value as { released?: boolean }).released) throw new Error('storage full')
  }
  const failed = await h.post(request)
  assert.equal(failed.status, 409)
  assert.equal((await failed.json()).error.code, 'handoff-storage')
  assert.equal(h.manager.conversation(h.id)?.handoffPending, true)
  assert.deepEqual(h.rows(), pending)
  assert.deepEqual(saved(), before)
  assert.equal(deletes().length, 0)
  assert.equal((await h.post({ action: 'queue_remove', id: h.id, itemId: item.itemId, version: 0 })).status, 409)
  delete h.faults.beforePut
  assert.equal((await h.post(request)).status, 200)
  assert.equal((await h.post(request)).status, 200)
  assert.equal(h.manager.isAcpOwned(h.id), false)
  await h.manager.dispose()
  assert.equal(saved(), undefined)
  assert.deepEqual(deletes().map(r => r.params), [{ sessionId: 'original' }])
  assert.equal(h.received.length, 1)
})

test('archive and restart preserve the queue, only a reviewed force handoff discards it', async t => {
  const h = await running(t)
  const request = { ...enqueue(h.id, ''), attachments: [file] }
  await h.manager.act(request)
  await h.manager.stopForArchive(h.id)
  await h.manager.dispose()
  const restored = makeHarness(t, agent, {}, {}, h.domains)
  restored.native.stored.set(h.id, h.native.stored.get(h.id)!)
  await restored.ready
  const view = restored.manager.conversation(h.id)!
  assert.deepEqual(view.queuedPrompts?.[0]?.attachmentNames, ['photo.png'])
  assert.equal(restored.acps.length, 0)
  const release = { action: 'release', id: h.id, confirmedDeleteId: 'original' } as const
  await assert.rejects(restored.manager.act(release), /queued-prompts/)
  await assert.rejects(restored.manager.act({ ...release, force: true }), /queue changed/i)
  assert.equal(restored.manager.isAcpOwned(h.id), true)
  await restored.manager.act({ ...release, force: true, confirmedQueue: view.queue!.revision })
  await restored.manager.dispose()
  assert.deepEqual(Object.keys(restored.domains.get(conversationDomain.name)!.tables.queued_prompts!), [])
  assert.equal(restored.acps.flatMap(a => a.recorded).filter(r => r.method === 'session/delete').length, 1)
})

test('an enqueue arriving right after end_turn delivers once without touching queued_prompts', async t => {
  const h = await running(t)
  h.first.resolve('end_turn')
  await waitUntil(() => h.manager.conversation(h.id)?.status === 'idle')
  const reply = await h.post({ ...enqueue(h.id, 'Seamless follow-up'), attachments: [file] })
  assert.equal(reply.status, 200)
  await waitUntil(() => h.received.length === 2 && h.manager.conversation(h.id)?.status === 'idle')
  assert.deepEqual((h.received[1]?.prompt as { text?: string }[]).find(b => b.text)?.text, 'Seamless follow-up')
  assert.ok(JSON.stringify(h.received[1]).includes(file.data))
  assert.deepEqual(h.rows(), [])
  assert.deepEqual(Object.keys(h.domains.get(conversationDomain.name)!.tables.queued_prompts ?? {}), [])
})

for (const reason of ['cancelled', 'refusal', 'max_tokens', 'max_turn_requests']) {
  test(`an enqueue arriving after ${reason} rejects with 409 queue-changed and sends nothing`, async t => {
    const h = await running(t)
    h.first.resolve(reason)
    await waitUntil(() => h.manager.conversation(h.id)?.status === 'idle')
    const reply = await h.post(enqueue(h.id, 'Should not send'))
    assert.equal(reply.status, 409)
    assert.equal((await reply.json()).error.code, 'queue-changed')
    assert.equal(h.received.length, 1)
    assert.deepEqual(h.rows(), [])
    assert.deepEqual(Object.keys(h.domains.get(conversationDomain.name)!.tables.queued_prompts ?? {}), [])
  })
}

test('an idle enqueue after end_turn rejects with 409 queue-changed when a review row exists or recipient differs', async t => {
  const h = await running(t)
  const item = enqueue(h.id, 'Needs review')
  await h.manager.act(item)
  h.faults.beforeDelete = (table, key) => {
    if (table === 'queued_prompts' && key === item.itemId) throw new Error('cannot remove record')
  }
  h.first.resolve('end_turn')
  await waitUntil(() => h.rows()[0]?.state === 'review' && h.manager.conversation(h.id)?.status === 'idle')
  assert.equal(h.received.length, 2)
  for (const request of [
    enqueue(h.id, 'Behind review row'),
    { ...enqueue(h.id, 'Wrong profile'), profileId: 'other' },
    { ...enqueue(h.id, 'Wrong remote'), remoteId: 'other' },
  ]) {
    const reply = await h.post(request)
    assert.equal(reply.status, 409)
    assert.equal((await reply.json()).error.code, 'queue-changed')
  }
  assert.equal(h.received.length, 2)
  assert.deepEqual(h.rows().map(row => row.id), [item.itemId])
})
