import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { FakeAgentApi } from '../fixtures/fake-agent.mts'
import { deferred, makeHarness, waitUntil } from '../fixtures/session-harness.mts'
import { SESSION_API_PREFIX } from '../lib/dsh/sessions/routes.js'
import { conversationDomain } from '../lib/dsh/sessions/schema.js'

const hero = { profileId: 'codex', cwd: process.cwd() }
const image = { type: 'image', name: 'image.png', mediaType: 'image/png', data: 'aW1hZ2U=' } as const
const create = { ...hero, action: 'create', initialPrompt: 'First', attachments: [image] } as const
const agent = { sessionId: 'remote', sessionCapabilities: { resume: true }, promptCapabilities: { image: true } }

function select(id: string, currentValue: string, ...values: string[]) {
  return { id, name: id, type: 'select', currentValue, options: values.map(value => ({ value, name: value || 'Default' })) }
}

const first = [select('model', 'm1', 'm1', 'm2'), select('effort', 'low', 'low', 'medium')]
const second = [select('model', 'm2', 'm1', 'm2'), select('effort2', 'high', '', 'high')]

test('Hero changes the model first, re-resolves effort and stores only actual requests in the conversation summary', async t => {
  const changes: unknown[] = []
  const h = makeHarness(t, {
    ...agent, configOptions: first,
    onSetConfig(params, applied) {
      changes.push([params.configId, params.value])
      if (params.value === 'm2') return [second[0], { ...second[1], category: 'thought_level' }]
      return applied
    },
  })
  await h.ready
  const stagedId = await h.manager.act({ action: 'stage', ...hero })
  assert.ok(stagedId)
  const change = { action: 'stage_config_model', id: stagedId, model: 'm2', effort: '' } as const
  const pending = h.manager.act(change)
  await assert.rejects(h.manager.act({ ...create, stagedId }), /in progress/u)
  await pending
  assert.deepEqual(changes, [['model', 'm2'], ['effort2', '']])
  const catalog = h.manager.state().observedCatalogs?.codex
  assert.deepEqual(catalog?.effortsByModel.m1.map((item: { id: string }) => item.id), ['low', 'medium'])
  assert.deepEqual(catalog?.effortsByModel.m2.map((item: { id: string }) => item.id), ['', 'high'])
  const id = await h.manager.act({ ...create, stagedId })
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  const lastUsed = { model: 'm2', effort: '' }
  assert.deepEqual(h.manager.state().conversations[0].lastUsed, lastUsed)
  await h.manager.act({ action: 'config_model', id, model: 'm2', effort: 'high' })
  assert.deepEqual(h.manager.conversation(id)?.lastUsed, lastUsed)
  await h.manager.dispose()
  const saved = h.domains.get(conversationDomain.name)!.tables
  assert.deepEqual(saved.preferences.codex, { model: 'm2', effort: 'high' })
  assert.deepEqual(saved.observed_catalog.codex, catalog)
  const restored = makeHarness(t, {}, {}, {}, h.domains)
  await restored.ready
  assert.deepEqual(restored.manager.state().observedCatalogs?.codex, catalog)
  assert.deepEqual(restored.manager.state().conversations[0].lastUsed, lastUsed)
  assert.equal(restored.acps.length, 0)
})

test('partial Hero success keeps the real model, blocks promotion and allows explicit selection of the current value', async t => {
  const h = makeHarness(t, { ...agent, configOptions: first,
    onSetConfig(params) { return params.value === 'm2' ? [second[0], { ...second[1], id: 'effort' }] : undefined },
  })
  const id = await h.manager.act({ action: 'stage', ...hero })
  assert.ok(id)
  await assert.rejects(h.manager.act({ action: 'stage_config_model', id, model: 'm2', effort: 'low' }), /not offered/u)
  assert.equal(h.manager.state().staged?.configOptions[0].currentValue, 'm2')
  assert.match(h.manager.state().staged!.modelConfigConflict!, /low/u)
  await assert.rejects(h.manager.act({ action: 'stage_config_confirm', id }), /Select an available/u)
  const path = `${SESSION_API_PREFIX}/action`
  const reply = await h.routes.get(path)!.fetch(new Request(`https://example.invalid${path}`, {
    method: 'POST', body: JSON.stringify({ ...create, stagedId: id }), headers: { 'Content-Type': 'application/json' },
  }))
  assert.equal(reply.status, 409)
  assert.equal((await reply.json()).error.code, 'model-conflict')
  assert.equal(h.native.stored.size, 0)
  assert.ok(!h.acps[0].recorded.some(r => r.method === 'session/prompt'))
  await h.manager.act({ action: 'stage_config', id, optionId: 'effort', value: 'high' })
  assert.equal(h.manager.state().staged?.modelConfigConflict, undefined)
  const promoted = await h.manager.act({ ...create, stagedId: id })
  assert.ok(promoted)
  await waitUntil(() => h.manager.conversation(promoted)?.status === 'idle')
  assert.deepEqual(h.manager.conversation(promoted)?.lastUsed, { model: 'm2', effort: 'high' })
})

for (const mode of ['prompt', 'queue_send'] as const) {
  test(`restoring an unavailable effort before ${mode} leaves native history, attachments and pending rows intact`, async t => {
    const finish = deferred<string>()
    const h = makeHarness(t, count => count === 0
      ? { ...agent, configOptions: first, onPrompt: () => finish.promise }
      : { ...agent, configOptions: [first[0], select('effort', 'medium', 'medium')] })
    await h.ready
    const id = await h.manager.act(create)
    assert.ok(id)
    await waitUntil(() => h.acps[0]?.recorded.some(r => r.method === 'session/prompt'))
    const itemId = randomUUID()
    await h.manager.act({ action: 'enqueue', id, itemId, profileId: hero.profileId, remoteId: 'remote', text: 'Later', attachments: [image] })
    finish.resolve('cancelled')
    await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
    await h.manager.act({ action: 'disconnect', id })
    const rows = h.manager.conversation(id)?.queuedPrompts
    const events = h.native.stored.get(id)!.events.length
    const send = () => mode === 'prompt'
      ? h.manager.act({ action: 'prompt', id, text: 'Retry', attachments: [image] })
      : h.manager.act({ action: 'queue_send', id, itemId, version: 0, mode: 'prompt' })
    await assert.rejects(send(), /low/u)
    await assert.rejects(send(), /low/u)
    assert.equal(h.acps.length, 2)
    assert.ok(!h.acps[1].recorded.some(r => r.method === 'session/prompt'))
    assert.deepEqual(h.manager.conversation(id)?.queuedPrompts, rows)
    assert.equal(h.native.stored.get(id)!.events.length, events)
    assert.equal(h.manager.conversation(id)?.status, 'idle')
    assert.deepEqual(h.manager.conversation(id)?.lastUsed, { model: 'm1', effort: 'low' })
    await h.manager.act({ action: 'config_model', id, model: 'm1', effort: 'medium' })
    assert.equal(h.manager.conversation(id)?.modelConfigConflict, undefined)
    assert.ok(!h.acps[1].recorded.some(r => r.method === 'session/prompt'))
    await send()
    await waitUntil(() => h.manager.conversation(id)?.lastUsed?.effort === 'medium')
    assert.ok(JSON.stringify(h.acps[1].recorded).includes(image.data))
  })
}

test('a live agent dropping all options blocks steering and automatic dequeue until explicit confirmation', async t => {
  const finish = deferred<string>()
  let peer: FakeAgentApi | undefined
  const h = makeHarness(t, { ...agent, configOptions: first, steering: true,
    onPrompt(_, api) { peer = api; return finish.promise },
  })
  await h.ready
  const id = await h.manager.act(create)
  assert.ok(id)
  await waitUntil(() => !!peer)
  const itemId = randomUUID()
  await h.manager.act({ action: 'enqueue', id, itemId, profileId: hero.profileId, remoteId: 'remote', text: 'Queued' })
  peer!.update({ sessionUpdate: 'config_option_update', configOptions: [] })
  await waitUntil(() => !!h.manager.conversation(id)?.modelConfigConflict)
  await assert.rejects(h.manager.act({ action: 'steer', id, text: 'Steer' }), /changed/u)
  assert.ok(!h.acps[0].recorded.some(r => r.method === '_session/steering'))
  finish.resolve('end_turn')
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  assert.equal(h.manager.conversation(id)?.queuedPrompts?.[0].state, 'pending')
  await h.manager.act({ action: 'config_confirm', id })
  assert.equal(h.manager.conversation(id)?.modelConfigConflict, undefined)
  assert.equal(h.acps[0].recorded.filter(r => r.method === 'session/prompt').length, 1)
  await h.manager.act({ action: 'queue_send', id, itemId, version: 0, mode: 'prompt' })
  assert.equal(h.manager.conversation(id)?.queuedPrompts, undefined)
  assert.equal(h.manager.conversation(id)?.lastUsed, undefined)
})

test('a conflict while persisting an automatic dispatch reverts the exact pending row', async t => {
  const finish = deferred<string>()
  let peer: FakeAgentApi | undefined
  const h = makeHarness(t, { ...agent, configOptions: first,
    onPrompt(_, api) { peer = api; return finish.promise },
  })
  await h.ready
  const id = await h.manager.act(create)
  assert.ok(id)
  await waitUntil(() => !!peer)
  const itemId = randomUUID()
  await h.manager.act({ action: 'enqueue', id, itemId, profileId: hero.profileId, remoteId: 'remote', text: 'Keep', attachments: [image] })
  const queued = h.manager.conversation(id)?.queuedPrompts
  const rows = h.domains.get(conversationDomain.name)!.tables.queued_prompts
  const row = structuredClone(rows[itemId])
  let reverted = false
  h.faults.beforePut = async (table, _, value) => {
    if (table !== 'queued_prompts') return
    if ((value as { state: string }).state === 'sending') {
      peer!.update({ sessionUpdate: 'config_option_update', configOptions: [first[0], select('effort', 'medium', 'medium')] })
      await waitUntil(() => !!h.manager.conversation(id)?.modelConfigConflict)
    } else reverted = true
  }
  finish.resolve('end_turn')
  await waitUntil(() => reverted && h.manager.conversation(id)?.queuedPrompts?.[0].version === 0)
  assert.deepEqual(rows[itemId], row)
  assert.deepEqual(h.manager.conversation(id)?.queuedPrompts, queued)
  assert.equal(h.acps[0].recorded.filter(r => r.method === 'session/prompt').length, 1)
})

test('a missing receipt cannot be cleared by silently trusting the same cached selection', async t => {
  const h = makeHarness(t, { ...agent, configOptions: first, setConfigResult: {} })
  const id = await h.manager.act({ action: 'stage', ...hero })
  assert.ok(id)
  const choose = (model: string) => h.manager.act({ action: 'stage_config_model', id, model })
  await assert.rejects(choose('m2'), /configOptions/u)
  await assert.rejects(choose('m1'), /configOptions/u)
  assert.equal(h.acps[0].recorded.filter(r => r.method === 'session/set_config_option').length, 2)
  await assert.rejects(h.manager.act({ ...create, stagedId: id }), /configOptions/u)
  assert.equal(h.native.stored.size, 0)
})

test('a send during preload validates the ready client before creating the first native turn', async t => {
  const gate = deferred<void>()
  const h = makeHarness(t, { ...agent, configOptions: [select('model', 'retired', 'm1')], onSessionNew: () => gate.promise })
  await h.ready
  const staging = h.manager.act({ action: 'stage', ...hero })
  const stagedId = h.manager.state().staged!.id
  const sending = h.manager.act({ ...create, stagedId })
  gate.resolve()
  await staging
  await assert.rejects(sending, /retired/u)
  assert.equal(h.native.stored.size, 0)
  assert.equal(h.manager.state().staged?.id, stagedId)
})

test('an agent change during the first native flush interrupts the recorded turn and rejects the Hero action', async t => {
  let peer: FakeAgentApi | undefined
  const h = makeHarness(t, { ...agent, configOptions: first, onSessionNew(_, api) { peer = api } })
  const stagedId = await h.manager.act({ action: 'stage', ...hero })
  assert.ok(stagedId)
  const sessions = h.ctx.get('sessions')!
  const flush = sessions.flush.bind(sessions)
  let inject = true
  sessions.flush = async session => {
    if (inject) {
      inject = false
      peer!.update({ sessionUpdate: 'config_option_update', configOptions: [] })
      await waitUntil(() => !!h.manager.state().staged?.modelConfigConflict)
    }
    return flush(session)
  }
  await assert.rejects(h.manager.act({ ...create, stagedId }), /changed/u)
  assert.ok(!h.acps[0].recorded.some(r => r.method === 'session/prompt'))
  const summary = h.manager.state().conversations[0]
  assert.ok(summary.modelConfigConflict)
  assert.equal(summary.lastUsed, undefined)
  assert.ok(h.native.stored.get(summary.id)?.events.some(e => e.type === 'turn/end'))
})

test('older records seed an offline catalog without guessing lastUsed or opening an agent', async t => {
  const h = makeHarness(t, { ...agent, configOptions: first })
  await h.ready
  const id = await h.manager.act(create)
  assert.ok(id)
  await waitUntil(() => h.manager.conversation(id)?.status === 'idle')
  await h.manager.dispose()
  const tables = h.domains.get(conversationDomain.name)!.tables
  delete tables.observed_catalog
  delete (tables.conversations[id] as { lastUsed?: unknown }).lastUsed
  const restored = makeHarness(t, {}, {}, {}, h.domains)
  await restored.ready
  const state = restored.manager.state()
  assert.deepEqual(state.observedCatalogs?.codex.models.map((m: { id: string }) => m.id), ['m1', 'm2'])
  assert.equal(state.observedCatalogs?.codex.effortsByModel.m2, undefined)
  assert.equal(state.conversations[0].lastUsed, undefined)
  assert.equal(restored.acps.length, 0)
})

test('steering that starts a new turn records the newly advertised effort only upon acceptance', async t => {
  const finish = deferred<string>()
  let peer: FakeAgentApi | undefined
  const h = makeHarness(t, { ...agent, configOptions: [first[0]], steering: true,
    onPrompt(_, api) { peer = api; return finish.promise },
    onSteer() { return { outcome: 'startedNewTurn' } },
  })
  await h.ready
  const id = await h.manager.act(create)
  assert.ok(id)
  await waitUntil(() => !!peer)
  peer!.update({ sessionUpdate: 'config_option_update', configOptions: first })
  await waitUntil(() => h.manager.conversation(id)?.configOptions.length === 2)
  assert.deepEqual(h.manager.conversation(id)?.lastUsed, { model: 'm1' })
  await h.manager.act({ action: 'steer', id, text: 'Steer' })
  assert.deepEqual(h.manager.conversation(id)?.lastUsed, { model: 'm1', effort: 'low' })
  finish.resolve('end_turn')
})

test('observed options, offline preferences, lastExecutor, and preferredOptions persist across restarts', async t => {
  const mode = select('mode', 'default', 'default', 'plan')
  const h = makeHarness(t, { ...agent, configOptions: [...first, mode] }, { presetMode: 'auto' })
  await h.ready

  // Stage with an explicit Hero mode override; baseline observed_options keeps the agent default, not 'plan'.
  const stagedId = await h.manager.act({ action: 'stage', ...hero, preferredOptions: { mode: 'plan' } })
  assert.ok(stagedId)
  assert.equal(h.manager.state().staged?.configOptions.find((o: { id: string; currentValue?: unknown }) => o.id === 'mode')?.currentValue, 'plan')
  await h.manager.act({ action: 'unstage', id: stagedId })

  // Offline profile_config and profile_model validate against observed catalog and update preferences.
  await h.manager.act({ action: 'profile_config', profileId: 'codex', optionId: 'model', value: 'm2' })
  assert.deepEqual(h.manager.state().preferences?.codex, { model: 'm2' })
  await assert.rejects(
    h.manager.act({ action: 'profile_config', profileId: 'codex', optionId: 'mode', value: 'plan' }),
    /not a persisted/,
  )
  await assert.rejects(
    h.manager.act({ action: 'profile_model', profileId: 'codex', model: 'ghost' }),
    /unavailable/,
  )
  await h.manager.act({ action: 'profile_model', profileId: 'codex', model: 'm1', effort: 'medium' })
  assert.deepEqual(h.manager.state().preferences?.codex, { model: 'm1', effort: 'medium' })

  await h.manager.act({ action: 'hero_select', target: { kind: 'acp', profileId: 'codex' } })
  assert.deepEqual(h.manager.state().lastExecutor, { kind: 'acp', profileId: 'codex' })
  await assert.rejects(
    h.manager.act({ action: 'hero_select', target: { kind: 'acp', profileId: 'missing' } }),
    /unknown ACP profile/,
  )

  await h.manager.dispose()
  const reopened = makeHarness(t, { ...agent, configOptions: [...first, mode] }, {}, {}, h.domains)
  await reopened.ready
  assert.deepEqual(reopened.manager.state().lastExecutor, { kind: 'acp', profileId: 'codex' })
  assert.deepEqual(reopened.manager.state().preferences?.codex, { model: 'm1', effort: 'medium' })
  assert.equal(reopened.manager.state().observedOptions?.codex.length, 3)

  // Creating with preferredOptions applies mode strictly and ignores stale extra options.
  const id = await reopened.manager.act({ ...create, preferredOptions: { mode: 'plan', removed_opt: 'x' } })
  assert.ok(id)
  await waitUntil(() => reopened.manager.conversation(id)?.status === 'idle')
  assert.equal(reopened.manager.conversation(id)?.configOptions.find((o: { id: string; currentValue?: unknown }) => o.id === 'mode')?.currentValue, 'plan')
  assert.equal(reopened.manager.state().observedOptions?.codex.find((o: { id: string; currentValue?: unknown }) => o.id === 'mode')?.currentValue, 'default')
})
