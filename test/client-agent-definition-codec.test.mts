import assert from 'node:assert/strict'
import test from 'node:test'
import { ACP_PRESETS, MAX_TIMER_DELAY_MS } from '@miorin/acp-client/core'
import type { AgentEditorTranslator } from '../src/client/agent-definition-codec.ts'
import {
  draftArgs,
  draftFromDefinition,
  draftFromPreset,
  emptyAgentDraft,
  formatCommandPreview,
  nextAvailableId,
  parseFormDraft,
  parseJsonDefinition,
  parseKvLines,
  parseMcpServersText,
  parseSessionOptionsLines,
  profileJson,
  summarizeMcpServers,
} from '../lib/client/agent-definition-codec.js'

const t: AgentEditorTranslator = key => key

test('nextAvailableId picks first non-colliding suffix within 32 chars', () => {
  assert.equal(nextAvailableId('codex', new Set(['claude'])), 'codex')
  assert.equal(nextAvailableId('codex', new Set(['codex', 'codex-2'])), 'codex-3')
  const longId = 'a'.repeat(32)
  assert.equal(nextAvailableId(longId, new Set([longId])), longId)
})

test('formatCommandPreview quotes empty, spaced, and escaped arguments', () => {
  assert.equal(formatCommandPreview('', []), '—')
  assert.equal(formatCommandPreview('  npx  ', []), 'npx')
  assert.equal(
    formatCommandPreview('my cli', ['', 'a b', 'x"y', 'c\\d', 'plain']),
    '"my cli" "" "a b" "x\\"y" "c\\\\d" plain',
  )
})

test('parseKvLines parses valid lines and rejects duplicate keys and bad syntax', () => {
  assert.deepEqual(parseKvLines('FOO=bar\n\nEMPTY=\n', false), {
    ok: true,
    record: { FOO: 'bar', EMPTY: '' },
  })
  assert.deepEqual(parseKvLines('BAD_LINE', false), { ok: false, reason: 'format' })
  assert.deepEqual(parseKvLines('=value', false), { ok: false, reason: 'format' })
  assert.deepEqual(parseKvLines('FOO=1\nFOO=2', false), { ok: false, reason: 'duplicateKey', key: 'FOO' })
  assert.deepEqual(parseKvLines('FOO=   ', true), { ok: false, reason: 'emptyValue' })
})

test('parseSessionOptionsLines handles booleans, quoted strings, and malformed quotes', () => {
  assert.deepEqual(parseSessionOptionsLines('fast=true\nsafe=false\nmode="true"\nraw=auto'), {
    ok: true,
    record: { fast: true, safe: false, mode: 'true', raw: 'auto' },
  })
  const badQuote = parseSessionOptionsLines('mode="\\x"')
  assert.equal(badQuote.ok, false)
  if (!badQuote.ok) {
    assert.equal(badQuote.reason, 'invalidQuote')
    assert.equal(badQuote.key, 'mode')
  }
  assert.deepEqual(parseSessionOptionsLines('mode="   "'), { ok: false, reason: 'emptyValue' })
})

test('parseMcpServersText accepts empty text and valid servers, rejects malformed JSON and invalid shape', () => {
  assert.deepEqual(parseMcpServersText('   '), { ok: true, value: [] })
  const valid = parseMcpServersText(JSON.stringify([
    { type: 'http', name: 'docs', url: 'https://mcp.example.com' },
    { type: 'stdio', name: 'local', command: 'node', args: ['srv.js'] },
  ]))
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.deepEqual(summarizeMcpServers(valid.value), [
      'docs (http: https://mcp.example.com)',
      'local (stdio: node srv.js)',
    ])
  }
  assert.equal(parseMcpServersText('{bad').ok, false)
  assert.deepEqual(parseMcpServersText('{}'), { ok: false, message: 'mcpServers must be an array' })
  assert.equal(parseMcpServersText('[{"type":"stdio","name":"bad"}]').ok, false)
})

test('parseFormDraft validates identity, duplicate keys, bad quotes, and strict decimal timeout', () => {
  const existing = new Set(['codex'])
  const invalidId = parseFormDraft({ ...emptyAgentDraft(), id: 'BAD!' }, t, {
    existingIds: existing,
    mode: 'add',
    requireRequired: false,
  })
  assert.equal(invalidId.ok, false)
  if (!invalidId.ok) {
    assert.equal(invalidId.field, 'id')
    assert.equal(invalidId.message, 'errIdRequired')
  }

  const dupId = parseFormDraft({ ...emptyAgentDraft(), id: 'codex' }, t, {
    existingIds: existing,
    mode: 'add',
    requireRequired: false,
  })
  assert.equal(dupId.ok, false)
  if (!dupId.ok) {
    assert.equal(dupId.field, 'id')
    assert.equal(dupId.message, 'errIdDuplicate')
  }

  const blankEdit = parseFormDraft(emptyAgentDraft(), t, {
    existingIds: existing,
    mode: 'add',
    requireRequired: false,
  })
  assert.equal(blankEdit.ok, true)

  const blankSave = parseFormDraft(emptyAgentDraft(), t, {
    existingIds: existing,
    mode: 'add',
    requireRequired: true,
  })
  assert.equal(blankSave.ok, false)
  if (!blankSave.ok) assert.equal(blankSave.field, 'id')

  const missingCmd = parseFormDraft({ ...emptyAgentDraft(), id: 'new-agent' }, t, {
    existingIds: existing,
    mode: 'add',
    requireRequired: true,
  })
  assert.equal(missingCmd.ok, false)
  if (!missingCmd.ok) assert.equal(missingCmd.field, 'command')

  for (const badTimeout of ['1e3', '0x10', '-5', '1.5', String(MAX_TIMER_DELAY_MS + 1)]) {
    const res = parseFormDraft(
      { ...emptyAgentDraft(), id: 'new-agent', command: 'echo', timeoutMsText: badTimeout },
      t,
      { existingIds: existing, mode: 'add', requireRequired: true },
    )
    assert.equal(res.ok, false, `expected timeout "${badTimeout}" to fail`)
    if (!res.ok) {
      assert.equal(res.field, 'timeout')
      assert.equal(res.message, 'errTimeoutInvalid')
    }
  }

  const ok = parseFormDraft(
    {
      ...emptyAgentDraft(),
      id: 'new-agent',
      command: 'npx',
      args: '-y\n\npkg',
      timeoutMsText: String(MAX_TIMER_DELAY_MS),
      envText: 'TOKEN=secret',
      sessionOptionsText: 'mode="true"\nfast=false',
    },
    t,
    { existingIds: existing, mode: 'add', requireRequired: true },
  )
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.ok(ok.value)
    assert.deepEqual(draftArgs({ ...emptyAgentDraft(), args: '-y\n\npkg' }), ['-y', 'pkg'])
    assert.equal(ok.value.timeoutMs, MAX_TIMER_DELAY_MS)
    const editJson = JSON.parse(profileJson(ok.value, 'edit')) as Record<string, unknown>
    assert.deepEqual(editJson.env, { TOKEN: 'secret' })
    const shareJson = JSON.parse(profileJson(ok.value, 'share')) as Record<string, unknown>
    assert.equal('env' in shareJson, false)
  }
})

test('preset, definition, and JSON round-trips preserve secrets in edit mode and redact on share', () => {
  const preset = ACP_PRESETS[0]
  assert.ok(preset)
  const draft = draftFromPreset(preset, new Set([preset.id]))
  assert.equal(draft.id, `${preset.id}-2`)
  assert.equal(draft.presetId, preset.id)

  const input = {
    id: 'custom',
    label: 'Custom',
    command: 'node',
    args: ['agent.js'],
    env: { API_KEY: 'top-secret' },
    sessionOptions: { mode: 'true', auto: true },
    mcpServers: [
      { type: 'stdio' as const, name: 's', command: 'node', args: ['mcp.js'], env: [{ name: 'K', value: 'V' }] },
      { type: 'http' as const, name: 'h', url: 'https://example.com', headers: [{ name: 'Authorization', value: 'Bearer x' }] },
    ],
    permission: 'ask' as const,
  }
  const shared = JSON.parse(profileJson(input, 'share')) as Record<string, unknown>
  assert.equal('env' in shared, false)
  assert.deepEqual(shared.mcpServers, [
    { type: 'stdio', name: 's', command: 'node', args: ['mcp.js'] },
    { type: 'http', name: 'h', url: 'https://example.com' },
  ])

  const parsed = parseJsonDefinition(profileJson(input, 'edit'), new Set(), 'add', undefined, undefined, t)
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.ok(parsed.value)
    assert.equal(parsed.value.draft.id, 'custom')
    const back = draftFromDefinition(parsed.value.input)
    assert.equal(back.envText, 'API_KEY=top-secret')
  }

  const blankJson = JSON.stringify({ id: '', label: '', command: '', args: [], permission: 'reject' })
  assert.equal(parseJsonDefinition(blankJson, new Set(), 'add', undefined, undefined, t).ok, false)
  const blankRoundTrip = parseJsonDefinition(blankJson, new Set(), 'add', undefined, undefined, t, {
    allowBlankRequired: true,
  })
  assert.equal(blankRoundTrip.ok, true)
  if (blankRoundTrip.ok) {
    assert.ok(blankRoundTrip.value)
    assert.equal(blankRoundTrip.value.draft.id, '')
    assert.equal(blankRoundTrip.value.draft.label, '')
    assert.equal(blankRoundTrip.value.draft.command, '')
  }

  const lockedMismatch = parseJsonDefinition(
    JSON.stringify({ id: 'other', label: 'Other', command: 'echo', args: [], permission: 'reject' }),
    new Set(['orig']),
    'edit',
    'orig',
    undefined,
    t,
  )
  assert.equal(lockedMismatch.ok, false)
  assert.equal(parseJsonDefinition('{"unknown":true}', new Set(), 'add', undefined, undefined, t).ok, false)
})
