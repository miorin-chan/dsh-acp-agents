import assert from 'node:assert/strict'
import test from 'node:test'
import {
  encodeFormElicitationAnswers,
  parseFormElicitationRequest,
  stripRecommendationMarker,
} from '../lib/acp-client.js'
import {
  buildDshLoggedAnswers,
  parseRawQuestionToolInput,
  toCanonicalDshOptionLabel,
  toDshLoggedQuestions,
} from '../lib/dsh/elicitation-log.js'

test('stripRecommendationMarker removes leading and trailing EN/ZH markers cleanly', () => {
  assert.deepEqual(stripRecommendationMarker('(Recommended) Option A'), { label: 'Option A', recommended: true })
  assert.deepEqual(stripRecommendationMarker('（推荐） 方案甲'), { label: '方案甲', recommended: true })
  assert.deepEqual(stripRecommendationMarker('（Recommended） Use Bun'), { label: 'Use Bun', recommended: true })
  assert.deepEqual(stripRecommendationMarker('Use pnpm (Recommended)'), { label: 'Use pnpm', recommended: true })
  assert.deepEqual(stripRecommendationMarker('保留原样 (推荐)'), { label: '保留原样', recommended: true })
  assert.deepEqual(stripRecommendationMarker('Plain option'), { label: 'Plain option', recommended: false })
  assert.deepEqual(stripRecommendationMarker('Recommended by docs'), { label: 'Recommended by docs', recommended: false })
  assert.equal(toCanonicalDshOptionLabel('Option A', true), 'Option A (Recommended)')
  assert.equal(toCanonicalDshOptionLabel('Option A', false), 'Option A')
})

test('parseFormElicitationRequest rejects unsupported modes, unsupported properties, and malformed schemas', () => {
  const unsupportedMode = parseFormElicitationRequest({ mode: 'url', url: 'https://example.com' })
  assert.equal(unsupportedMode.ok, false)
  if (!unsupportedMode.ok) {
    assert.equal(unsupportedMode.reason, 'unsupported-mode')
    assert.ok(unsupportedMode.message.length > 0)
  }

  for (const params of [
    { mode: 'form' },
    { mode: 'form', requestedSchema: { type: 'array' } },
    { mode: 'form', requestedSchema: { type: 'object', properties: 'nope' } },
    { mode: 'form', requestedSchema: { type: 'object', properties: { bad: 'not-an-object' } } },
    { mode: 'form', requestedSchema: { type: 'object', properties: { missingType: { title: 'No type' } } } },
    { mode: 'form', requestedSchema: { type: 'object', properties: { nested: { type: 'object' } } } },
    { mode: 'form', requestedSchema: { type: 'object', properties: { list: { type: 'array' } } } },
  ]) {
    const result = parseFormElicitationRequest(params)
    assert.equal(result.ok, false, `expected bad-schema for ${JSON.stringify(params)}`)
    if (!result.ok) {
      assert.equal(result.reason, 'bad-schema')
      assert.ok(result.message.length > 0)
    }
  }

  for (const params of [
    { mode: 'form', requestedSchema: { type: 'object', properties: { ext: { type: '_future' } } } },
    { mode: 'form', requestedSchema: { type: 'object', properties: { list: { type: 'array', items: { type: 'string' } } } } },
    { mode: 'form', requestedSchema: { type: 'object', properties: { emptyChoice: { type: 'string', enum: [] } } } },
  ]) {
    const result = parseFormElicitationRequest(params)
    assert.equal(result.ok, false, `expected unsupported-property for ${JSON.stringify(params)}`)
    if (!result.ok) {
      assert.equal(result.reason, 'unsupported-property')
      assert.ok(result.message.length > 0)
    }
  }
})

test('single-select preserves exact wire values separately from stripped display labels and rejects custom when closed', () => {
  const parsed = parseFormElicitationRequest({
    mode: 'form',
    message: 'Pick a layout',
    requestedSchema: {
      type: 'object',
      required: ['layout'],
      properties: {
        layout: {
          type: 'string',
          title: 'Folder layout',
          description: 'How top-level directories are grouped',
          oneOf: [
            { const: '(Recommended) flat', title: '(Recommended) Flat layout', description: 'One folder per character' },
            { const: 'nested', title: 'Nested layout' },
          ],
          default: '(Recommended) flat',
        },
      },
    },
  })
  assert.equal(parsed.ok, true)
  if (!parsed.ok || parsed.value === undefined) return

  assert.equal(parsed.value.questions.length, 1)
  const q = parsed.value.questions[0]!
  assert.equal(q.kind, 'select')
  if (q.kind !== 'select') return
  assert.equal(q.allowCustom, false)
  assert.equal(q.required, true)
  assert.equal(q.options[0]?.label, 'Flat layout')
  assert.equal(q.options[0]?.recommended, true)
  assert.equal(q.options[0]?.description, 'One folder per character')
  assert.deepEqual(q.defaultSelected, [q.options[0]!.value])
  assert.equal(toDshLoggedQuestions(parsed.value)[0]?.options?.[0]?.label, 'Flat layout (Recommended)')

  const rejectedCustom = encodeFormElicitationAnswers(parsed.value, [
    { id: 'layout', selected: [], custom: 'something else' },
  ])
  assert.equal(rejectedCustom.ok, false)

  const flatAnswers = [{ id: 'layout', selected: [q.options[0]!.value] }]
  const accepted = encodeFormElicitationAnswers(parsed.value, flatAnswers)
  assert.equal(accepted.ok, true)
  if (!accepted.ok) return
  assert.deepEqual(accepted.response, {
    action: 'accept',
    content: { layout: '(Recommended) flat' },
  })
  assert.deepEqual(buildDshLoggedAnswers(parsed.value, flatAnswers), [
    { id: 'layout', selected: ['Flat layout (Recommended)'] },
  ])
})

test('companion custom-answer fields pair by _meta, suffix, and standalone other while stripping sentinel options', () => {
  const parsed = parseFormElicitationRequest({
    mode: 'form',
    requestedSchema: {
      type: 'object',
      required: ['runtime', 'color'],
      properties: {
        runtime: {
          type: 'string',
          title: 'Runtime',
          enum: ['node', 'deno', 'other'],
        },
        runtime_other: {
          type: 'string',
          title: 'Other runtime',
        },
        color: {
          type: 'string',
          title: 'Color',
          enum: ['red', 'blue'],
        },
        custom_color_note: {
          type: 'string',
          _meta: { customAnswerFor: 'color' },
        },
      },
    },
  })
  assert.equal(parsed.ok, true)
  if (!parsed.ok || parsed.value === undefined) return

  assert.equal(parsed.value.questions.length, 2)
  const runtime = parsed.value.questions[0]!
  assert.equal(runtime.kind, 'select')
  if (runtime.kind !== 'select') return
  assert.equal(runtime.allowCustom, true)
  assert.deepEqual(runtime.options.map((o: { label: string }) => o.label), ['node', 'deno'])

  const color = parsed.value.questions[1]!
  assert.equal(color.kind, 'select')
  if (color.kind !== 'select') return
  assert.equal(color.allowCustom, true)
  assert.deepEqual(color.options.map((o: { label: string }) => o.label), ['red', 'blue'])

  const companionAnswers = [
    { id: 'runtime', selected: [], custom: 'bun' },
    { id: 'color', selected: [color.options[0]!.value], custom: 'crimson' },
  ]
  const encoded = encodeFormElicitationAnswers(parsed.value, companionAnswers)
  assert.equal(encoded.ok, true)
  if (!encoded.ok) return
  assert.deepEqual(encoded.response, {
    action: 'accept',
    content: {
      runtime: 'other',
      runtime_other: 'bun',
      color: 'red',
      custom_color_note: 'crimson',
    },
  })
  assert.deepEqual(buildDshLoggedAnswers(parsed.value, companionAnswers), [
    { id: 'runtime', selected: [], custom: 'bun' },
    { id: 'color', selected: ['red'], custom: 'crimson' },
  ])

  const singleStandaloneOther = parseFormElicitationRequest({
    mode: 'form',
    requestedSchema: {
      type: 'object',
      required: ['choice'],
      properties: {
        choice: { type: 'string', enum: ['a', 'b', 'Other'] },
        customAnswer: { type: 'string' },
      },
    },
  })
  assert.equal(singleStandaloneOther.ok, true)
  if (!singleStandaloneOther.ok || singleStandaloneOther.value === undefined) return
  assert.equal(singleStandaloneOther.value.questions.length, 1)
  const onlyQ = singleStandaloneOther.value.questions[0]!
  assert.equal(onlyQ.kind, 'select')
  if (onlyQ.kind !== 'select') return
  assert.deepEqual(onlyQ.options.map((o: { label: string }) => o.label), ['a', 'b'])
  const encodedSingle = encodeFormElicitationAnswers(singleStandaloneOther.value, [
    { id: 'choice', selected: [], custom: 'c' },
  ])
  assert.equal(encodedSingle.ok, true)
  if (!encodedSingle.ok) return
  assert.deepEqual(encodedSingle.response, {
    action: 'accept',
    content: { choice: 'Other', customAnswer: 'c' },
  })
})

test('open oneOf string branch allows direct custom input and multi-select enforces minItems/maxItems', () => {
  const parsed = parseFormElicitationRequest({
    mode: 'form',
    requestedSchema: {
      type: 'object',
      required: ['branch', 'tags'],
      properties: {
        branch: {
          type: 'string',
          anyOf: [
            { const: 'main', title: 'main' },
            { type: 'string' },
          ],
        },
        tags: {
          type: 'array',
          minItems: 1,
          maxItems: 2,
          items: {
            anyOf: [
              { const: 'ui', title: '(Recommended) UI' },
              { const: 'api', title: 'API' },
              { const: 'docs', title: 'Docs' },
            ],
          },
        },
      },
    },
  })
  assert.equal(parsed.ok, true)
  if (!parsed.ok || parsed.value === undefined) return

  const tags = parsed.value.questions[1]!
  assert.equal(tags.kind, 'select')
  if (tags.kind !== 'select') return
  assert.equal(tags.multiSelect, true)
  assert.equal(tags.minItems, 1)
  assert.equal(tags.maxItems, 2)

  assert.equal(encodeFormElicitationAnswers(parsed.value, [
    { id: 'branch', selected: [], custom: 'feat/elicitation' },
    { id: 'tags', selected: [] },
  ]).ok, false)

  assert.equal(encodeFormElicitationAnswers(parsed.value, [
    { id: 'branch', selected: [], custom: 'feat/elicitation' },
    { id: 'tags', selected: tags.options.map((o: { value: string }) => o.value) },
  ]).ok, false)

  const okAnswers = [
    { id: 'branch', selected: [], custom: 'feat/elicitation' },
    { id: 'tags', selected: [tags.options[0]!.value, tags.options[2]!.value] },
  ]
  const ok = encodeFormElicitationAnswers(parsed.value, okAnswers)
  assert.equal(ok.ok, true)
  if (!ok.ok) return
  assert.deepEqual(ok.response, {
    action: 'accept',
    content: { branch: 'feat/elicitation', tags: ['ui', 'docs'] },
  })
  assert.deepEqual(buildDshLoggedAnswers(parsed.value, okAnswers)[1], {
    id: 'tags',
    selected: ['UI (Recommended)', 'Docs'],
  })
})

test('validates boolean, text bounds/pattern safety, number/integer bounds, optional skip, and empty confirm', () => {
  const badPattern = parseFormElicitationRequest({
    mode: 'form',
    requestedSchema: {
      type: 'object',
      properties: { badRegex: { type: 'string', pattern: '[unclosed' } },
    },
  })
  assert.equal(badPattern.ok, false)
  if (!badPattern.ok) assert.equal(badPattern.reason, 'bad-schema')

  const form = parseFormElicitationRequest({
    mode: 'form',
    requestedSchema: {
      type: 'object',
      required: ['confirm', 'name', 'port'],
      properties: {
        confirm: { type: 'boolean', title: 'Enable cache' },
        name: { type: 'string', minLength: 2, maxLength: 5, pattern: '^[a-z]+$' },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
        ratio: { type: 'number', minimum: 0, maximum: 1 },
      },
    },
  })
  assert.equal(form.ok, true)
  if (!form.ok || form.value === undefined) return

  assert.equal(form.value.questions[0]?.kind, 'boolean')
  assert.equal(form.value.questions[2]?.kind, 'number')
  assert.equal(form.value.questions[2]?.kind === 'number' && form.value.questions[2].integer, true)
  assert.equal(form.value.questions[3]?.kind, 'number')
  assert.equal(form.value.questions[3]?.kind === 'number' && form.value.questions[3].integer, false)

  // Rejects short text, pattern mismatch, non-integer, and out-of-range number.
  assert.equal(encodeFormElicitationAnswers(form.value, [
    { id: 'confirm', selected: ['true'] },
    { id: 'name', selected: [], custom: 'a' },
    { id: 'port', selected: [], custom: '8080' },
  ]).ok, false)

  assert.equal(encodeFormElicitationAnswers(form.value, [
    { id: 'confirm', selected: ['true'] },
    { id: 'name', selected: [], custom: 'ABC' },
    { id: 'port', selected: [], custom: '8080' },
  ]).ok, false)

  assert.equal(encodeFormElicitationAnswers(form.value, [
    { id: 'confirm', selected: ['true'] },
    { id: 'name', selected: [], custom: 'ok' },
    { id: 'port', selected: [], custom: '3.14' },
  ]).ok, false)

  assert.equal(encodeFormElicitationAnswers(form.value, [
    { id: 'confirm', selected: ['true'] },
    { id: 'name', selected: [], custom: 'ok' },
    { id: 'port', selected: [], custom: '70000' },
  ]).ok, false)

  // Optional fields can be skipped when omitted.
  const ok = encodeFormElicitationAnswers(form.value, [
    { id: 'confirm', selected: ['true'] },
    { id: 'name', selected: [], custom: 'ok' },
    { id: 'port', selected: [], custom: '8080' },
  ])
  assert.equal(ok.ok, true)
  if (!ok.ok) return
  assert.deepEqual(ok.response, {
    action: 'accept',
    content: { confirm: true, name: 'ok', port: 8080 },
  })

  // Empty-properties schema acts as a confirmation dialog.
  const empty = parseFormElicitationRequest({
    mode: 'form',
    message: 'Continue deployment?',
    requestedSchema: { type: 'object', properties: {} },
  })
  assert.equal(empty.ok, true)
  if (!empty.ok || empty.value === undefined) return
  assert.equal(empty.value.questions[0]?.kind, 'boolean')
  const confirmYes = [{ id: empty.value.questions[0]!.id, selected: ['true'] }]
  assert.deepEqual(encodeFormElicitationAnswers(empty.value, confirmYes), {
    ok: true,
    response: { action: 'accept', content: {} },
  })
  assert.deepEqual(buildDshLoggedAnswers(empty.value, confirmYes), [
    { id: empty.value.questions[0]!.id, selected: ['Yes'] },
  ])
  const confirmNo = [{ id: empty.value.questions[0]!.id, selected: ['false'] }]
  assert.deepEqual(encodeFormElicitationAnswers(empty.value, confirmNo), {
    ok: true,
    response: { action: 'decline' },
  })
  assert.deepEqual(buildDshLoggedAnswers(empty.value, confirmNo), [
    { id: empty.value.questions[0]!.id, selected: ['No'] },
  ])
})

test('parseRawQuestionToolInput recognizes supported agent question tools and rejects others', () => {
  const input = {
    questions: [
      {
        question: 'Which layout should we use?',
        is_multi_select: false,
        options: ['(Recommended) Flat', 'Nested'],
      },
      {
        id: 'dup',
        header: 'Checks',
        question: 'Which checks?',
        multiSelect: true,
        options: [{ label: 'Lint (推荐)', description: 'Run eslint' }, { label: 'Tests' }],
      },
    ],
  }
  for (const title of ['Run ask_question', 'ask_user_question', 'AskUserQuestion', 'request_user_input', 'question']) {
    const parsed = parseRawQuestionToolInput(title, 'other', input)
    assert.ok(parsed !== undefined, `expected ${title} to be recognized`)
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0]?.options?.[0]?.label, 'Flat (Recommended)')
    assert.equal(parsed[1]?.multi_select, true)
    assert.equal(parsed[1]?.options?.[0]?.label, 'Lint (Recommended)')
    assert.equal(parsed[1]?.options?.[0]?.description, 'Run eslint')
  }
  assert.equal(parseRawQuestionToolInput('Read file', 'read', input), undefined)
  assert.equal(parseRawQuestionToolInput('Run command', 'other', { command: 'ls' }), undefined)
})

test('parses and encodes live agy acp 1.5.26 elicitation/create payload for both option and free-form input', () => {
  const parsed = parseFormElicitationRequest({
    sessionId: '92b586ba-f90a-4b59-8c23-194a5a59f84e',
    toolCallId: 'call_17712091098366605612',
    mode: 'form',
    message: 'The agent has a question.',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: {
          type: 'string',
          title: 'Pick a color',
          oneOf: [
            { const: '1', title: '(Recommended) Blue' },
            { const: '2', title: 'Green' },
          ],
        },
        q1_other: {
          type: 'string',
          title: 'Other',
          description: 'Optional free-form answer to: Pick a color',
        },
      },
    },
  })
  assert.equal(parsed.ok, true)
  if (!parsed.ok || parsed.value === undefined) return

  assert.equal(parsed.value.questions.length, 1)
  const q = parsed.value.questions[0]!
  assert.equal(q.kind, 'select')
  if (q.kind !== 'select') return
  assert.equal(q.id, 'q1')
  assert.equal(q.question, 'Pick a color')
  assert.equal(q.allowCustom, true)
  assert.equal(q.required, false)
  assert.deepEqual(q.options, [
    { value: '1', label: 'Blue', recommended: true },
    { value: '2', label: 'Green' },
  ])

  const pickedAnswers = [{ id: 'q1', selected: ['1'] }]
  assert.deepEqual(encodeFormElicitationAnswers(parsed.value, pickedAnswers), {
    ok: true,
    response: { action: 'accept', content: { q1: '1' } },
  })
  assert.deepEqual(buildDshLoggedAnswers(parsed.value, pickedAnswers), [
    { id: 'q1', selected: ['Blue (Recommended)'] },
  ])

  const customAnswers = [{ id: 'q1', selected: [], custom: 'Teal' }]
  assert.deepEqual(encodeFormElicitationAnswers(parsed.value, customAnswers), {
    ok: true,
    response: { action: 'accept', content: { q1_other: 'Teal' } },
  })
  assert.deepEqual(buildDshLoggedAnswers(parsed.value, customAnswers), [
    { id: 'q1', selected: [], custom: 'Teal' },
  ])
})
