import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeConfig } from '../lib/config.js'

test('normalizes profiles and plugin defaults', () => {
  const config = normalizeConfig({
    profiles: [{
      id: 'opencode',
      command: 'opencode',
      args: ['acp'],
      env: { OPENCODE_SESSION: 'x' },
      model: 'opencode/deepseek-v4.1-flash-free',
      effort: 'high',
    }],
  })
  assert.equal(config.toolName, 'ask_acp')
  assert.equal(config.rootOnly, true)
  assert.equal(config.timeoutMs, 15 * 60 * 1000)
  assert.equal(config.maxOutputChars, 100_000)
  assert.deepEqual(config.profiles[0], {
    id: 'opencode',
    label: 'opencode',
    command: 'opencode',
    args: ['acp'],
    env: { OPENCODE_SESSION: 'x' },
    permission: 'reject',
    model: 'opencode/deepseek-v4.1-flash-free',
    effort: 'high',
  })
})

test('accepts an empty profile list and explicit settings', () => {
  const config = normalizeConfig({
    profiles: [],
    toolName: 'ask_vendor',
    rootOnly: false,
    timeoutMs: 60_000,
    maxOutputChars: 2_000,
  })
  assert.deepEqual(config.profiles, [])
  assert.equal(config.toolName, 'ask_vendor')
  assert.equal(config.rootOnly, false)
  assert.equal(config.timeoutMs, 60_000)
  assert.equal(config.maxOutputChars, 2_000)
})

test('keeps per-profile timeouts and explicit config ids', () => {
  const config = normalizeConfig({
    profiles: [{
      id: 'codex',
      command: 'npx',
      args: ['-y', '@agentclientprotocol/codex-acp'],
      permission: 'allow',
      timeoutMs: 120_000,
      modelConfigId: 'model',
      effortConfigId: 'reasoning_effort',
    }],
  })
  assert.equal(config.profiles[0]?.permission, 'allow')
  assert.equal(config.profiles[0]?.timeoutMs, 120_000)
  assert.equal(config.profiles[0]?.modelConfigId, 'model')
  assert.equal(config.profiles[0]?.effortConfigId, 'reasoning_effort')
})

test('rejects duplicate profile ids', () => {
  assert.throws(
    () => normalizeConfig({
      profiles: [
        { id: 'claude', command: 'claude-acp' },
        { id: 'claude', command: 'claude-acp' },
      ],
    }),
    /used by more than one profile/u,
  )
})

test('rejects unknown fields and malformed values', () => {
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'x', command: 'x', modelName: 'm' }] }),
    /modelName is not a recognized field/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'Bad Id', command: 'x' }] }),
    /must start with a lowercase letter/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'x', command: 'x', permission: 'ask' }] }),
    /must be "allow" or "reject"/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'x', command: '', }] }),
    /non-empty string/u,
  )
  assert.throws(
    () => normalizeConfig({ toolName: 'Ask ACP' }),
    /toolName must start with a lowercase letter/u,
  )
})

test('rejects malformed timeouts', () => {
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'x', command: 'x', timeoutMs: 0 }] }),
    /positive integer/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'x', command: 'x', timeoutMs: 86_400_001 }] }),
    /positive integer/u,
  )
  assert.throws(
    () => normalizeConfig({ timeoutMs: 1.5 }),
    /positive integer/u,
  )
})
