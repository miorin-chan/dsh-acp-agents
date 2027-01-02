import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { createFakeAcp, type FakeAcp, type FakeAgentOptions } from '../fixtures/fake-agent.mts'
import { startAcpRun } from '../lib/acp.js'
import type { AcpRunSpec } from '../src/lib/acp.ts'

const mode = { id: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }] }
const format = { id: 'format', type: 'select', currentValue: 'text', options: [{ value: 'text' }, { value: 'json' }] }

type Selections = Partial<Pick<AcpRunSpec, 'sessionOptions' | 'model' | 'effort' | 'presetMode'>> & Pick<AcpRunSpec, 'sessionOptions'>

async function start(t: TestContext, fake: FakeAcp, selections: Selections) {
  const run = await startAcpRun({
    cwd: process.cwd(), prompt: [{ type: 'text', text: 'test' }], parent: { id: 'parent' } as never,
    signal: new AbortController().signal,
  }, {
    command: 'fake-acp', args: [], env: {}, spawn: fake.spawn, permission: 'reject',
    maxOutputChars: 1000, disposeEofGraceMs: 50, disposeGraceMs: 50, ...selections,
  })
  t.after(() => run.dispose())
  return run
}

test('selects the preset after other options change the advertised modes', async t => {
  const fake = createFakeAcp({
    configOptions: [format, { ...mode, options: [{ value: 'default' }] }],
    onSetConfig: ({ configId }, applied) => configId === 'format' ? [applied[0], mode] : applied,
  })
  const run = await start(t, fake, { presetMode: 'auto', sessionOptions: { format: 'json' } })
  assert.equal((await run.result).stopReason, 'completed')
  assert.deepEqual(fake.recorded.filter(call => call.method === 'session/set_config_option').map(call => (call.params as { value: unknown }).value), ['json', 'auto'])
})

for (const [name, agent, sessionOptions, error] of [
  ['no mode selector', { configOptions: [] }, {}, /auto.*sessionOptions.mode/u],
  ['only unrestricted choices', { configOptions: [{ ...mode, options: [{ value: 'bypassPermissions' }] }] }, {}, /auto.*sessionOptions.mode/u],
  ['explicit mode even when equal to the preset', { configOptions: [{ ...mode, options: [{ value: 'default' }] }] }, { mode: 'auto' }, /"auto" is not offered/u],
  ['wrong fallback receipt', { configOptions: [{ ...mode, currentValue: 'other', options: [{ value: 'default' }] }], onSetConfig: () => [{ ...mode, currentValue: 'other' }] }, {}, /default.*other/u],
] as const) {
  test(`stops before prompting for ${name}`, async t => {
    const fake = createFakeAcp(agent)
    await assert.rejects(start(t, fake, { presetMode: 'auto', sessionOptions }), { stage: 'configuration', message: error })
    assert.equal(fake.recorded.some(call => call.method === 'session/prompt'), false)
    assert.deepEqual(fake.events, ['eof'])
  })
}

const failures: {
  name: string
  sessionOptions: Record<string, string>
  agent: FakeAgentOptions
  error: RegExp
}[] = [
  {
    name: 'its receipt reports a different value',
    sessionOptions: { mode: 'auto' },
    agent: { configOptions: [mode], onSetConfig: () => [mode] },
    error: /"mode".*"auto".*"default"/u,
  },
  {
    name: 'the next option resets it',
    sessionOptions: { mode: 'auto', format: 'json' },
    agent: {
      configOptions: [mode, format],
      onSetConfig: ({ configId }) => configId === 'format' ? [mode, { ...format, currentValue: 'json' }] : undefined,
    },
    error: /"mode".*"auto".*"default"/u,
  },
  {
    name: 'a configuration update removes it after its receipt',
    sessionOptions: { mode: 'auto' },
    agent: {
      configOptions: [mode],
      afterConfigResponse(api, selection) {
        if (selection?.configId === 'mode') api.update({ sessionUpdate: 'config_option_update', configOptions: [] })
      },
    },
    error: /"mode".*"auto".*not advertised/u,
  },
]

for (const { name, sessionOptions, agent, error } of failures) {
  test(`rejects a session option before prompting when ${name}`, async (t) => {
    const fake = createFakeAcp(agent)
    await assert.rejects(start(t, fake, { sessionOptions }), { name: 'AcpError', stage: 'configuration', message: error })
    assert.equal(fake.recorded.some(call => call.method === 'session/prompt'), false)
    assert.deepEqual(fake.events, ['eof'])
  })
}

for (const effort of ['high', 'unavailable']) {
  test(`resolves ${effort} against the model selected by sessionOptions`, async t => {
    const model = { id: 'engine', category: 'model', type: 'select', currentValue: 'a', options: [{ value: 'a' }, { value: 'b' }] }
    const depth = { id: 'depth', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low' }] }
    const fake = createFakeAcp({
      configOptions: [model, depth, format, mode],
      onSetConfig({ configId }, applied) {
        if (configId === model.id) return [{ ...model, currentValue: 'b' }, { ...depth, options: [{ value: 'low' }, { value: 'high' }] }, format, mode]
        return applied
      },
    })
    const starting = start(t, fake, { sessionOptions: { format: 'json', engine: 'b', mode: 'auto', depth: 'low' }, effort })
    if (effort === 'high') {
      assert.equal((await (await starting).result).stopReason, 'completed')
    } else {
      await assert.rejects(starting, /"unavailable" is not offered by "depth"; available values: low, high/u)
    }
    const selections = fake.recorded.filter(call => call.method === 'session/set_config_option').map(call => call.params)
    assert.deepEqual(selections, (effort === 'high'
      ? [['engine', 'b'], ['depth', 'high'], ['format', 'json'], ['mode', 'auto']]
      : [['engine', 'b']]).map(([configId, value]) => ({ sessionId: 'sess-test', configId, value })))
    assert.equal(fake.recorded.some(call => call.method === 'session/prompt'), effort === 'high')
  })
}

test('keeps sessionOptions in profile order without a dedicated effort', async t => {
  const model = { id: 'model', category: 'model', type: 'select', currentValue: 'a', options: [{ value: 'a' }, { value: 'b' }] }
  const fake = createFakeAcp({ configOptions: [mode, model, format] })
  const run = await start(t, fake, { sessionOptions: { mode: 'auto', model: 'b', format: 'json' } })
  assert.equal((await run.result).stopReason, 'completed')
  const selections = fake.recorded.filter(call => call.method === 'session/set_config_option')
  assert.deepEqual(selections.map(call => (call.params as { configId: string }).configId), ['mode', 'model', 'format'])
})

test('verifies extra session options alongside the higher-priority model and effort', async (t) => {
  const fake = createFakeAcp({ configOptions: [
    { id: 'engine', category: 'model', type: 'select', currentValue: 'a', options: [{ value: 'a' }, { value: 'b' }] },
    { id: 'depth', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
    mode,
  ] })
  const run = await start(t, fake, { model: 'b', effort: 'high', sessionOptions: { engine: 'a', depth: 'low', mode: 'auto' } })
  assert.equal((await run.result).stopReason, 'completed')
  const writes = fake.recorded.filter(call => call.method === 'session/set_config_option')
  assert.deepEqual(writes.map(call => call.params), [
    { sessionId: 'sess-test', configId: 'engine', value: 'b' },
    { sessionId: 'sess-test', configId: 'depth', value: 'high' },
    { sessionId: 'sess-test', configId: 'mode', value: 'auto' },
  ])
})
