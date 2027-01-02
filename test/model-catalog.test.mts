import assert from 'node:assert/strict'
import test from 'node:test'
import { modelChoice, modelConflict, observeCatalog } from '../lib/acp-client.js'
import { actionSchema, conversationDomain } from '../lib/dsh/sessions/schema.js'

const profile = { modelConfigId: 'engine', effortConfigId: 'depth' }
const first = { id: 'engine', name: 'Engine', type: 'select', currentValue: 'a/1',
  options: [{ value: 'a/1', name: 'A' }], groups: [{ name: 'Others', options: [{ value: 'b', name: 'B' }] }] } as const
const depth = { id: 'depth', name: 'Depth', type: 'select', currentValue: '',
  options: [{ value: '', name: 'Default' }, { value: 'high', name: 'Deep' }] } as const

test('observations retain independent effort lists, distinguish unseen models and skip identical writes', () => {
  const options = [{ ...first, id: 'model', currentValue: 'b' }, first, depth]
  assert.deepEqual(modelChoice(options, profile), { model: 'a/1', effort: '' })
  const initial = observeCatalog(options, profile)!
  assert.deepEqual(initial.models, [{ id: 'a/1', name: 'A' }, { id: 'b', name: 'B', group: 'Others' }])
  assert.deepEqual(initial.effortsByModel, { 'a/1': [{ id: '', name: 'Default' }, { id: 'high', name: 'Deep' }] })
  const next = [{ ...first, currentValue: 'b' }]
  const saved = conversationDomain.tables.observed_catalog.valueSchema.parse(observeCatalog(next, profile, initial))
  assert.deepEqual(saved.effortsByModel, { ...initial.effortsByModel, b: [] })
  assert.equal(observeCatalog(next, profile, saved), undefined)
  assert.equal(observeCatalog(options, profile, saved), undefined)
  assert.deepEqual(observeCatalog([{ ...first, groups: [] }], profile, saved)?.effortsByModel, { 'a/1': [] })
})

test('only advertised values validate against live options including grouped models and explicit defaults', () => {
  const options = [{ ...first, category: 'model', currentValue: 'b' }, { ...depth, id: 'reasoning_effort' }]
  assert.equal(modelConflict(options, undefined), undefined)
  assert.match(modelConflict([first, { ...depth, currentValue: 'gone' }], profile)!, /gone.*depth/)
  assert.match(modelConflict([{ ...first, currentValue: 'retired' }], profile)!, /retired.*engine/)
  assert.equal(modelChoice([depth], profile), undefined)
})

test('compound actions preserve an explicit empty effort and reject malformed or misnamed choices', () => {
  for (const action of ['stage_config_model', 'config_model']) {
    const request = { action, id: 'local', model: 'a/1' }
    assert.deepEqual(actionSchema.parse(request), request)
    assert.deepEqual(actionSchema.parse({ ...request, effort: '' }), { ...request, effort: '' })
    for (const invalid of [{ model: ' ' }, { effort: false }, { reasoningEffort: 'high' }]) {
      assert.equal(actionSchema.safeParse({ ...request, ...invalid }).success, false)
    }
  }
})
