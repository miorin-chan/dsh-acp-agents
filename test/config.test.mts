import assert from 'node:assert/strict'
import test from 'node:test'
import { PROFILE_KEYS, normalizeConfig } from '../lib/acp-client.js'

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
  assert.equal(config.delegation, undefined)
  assert.equal(config.maxDepth, 1)
  assert.equal(config.timeoutMs, undefined)
  assert.equal(config.sessionTimeoutMs, undefined)
  assert.equal(config.maxOutputChars, 100_000)
  assert.equal(config.disposeEofGraceMs, 6_000)
  assert.equal(config.disposeGraceMs, 3_000)
  assert.deepEqual(config.profiles[0], {
    id: 'opencode',
    label: 'opencode',
    command: 'opencode',
    args: ['acp'],
    env: { OPENCODE_SESSION: 'x' },
    sessionOptions: {},
    permission: 'reject',
    model: 'opencode/deepseek-v4.1-flash-free',
    effort: 'high',
  })
})

test('accepts an empty profile list and explicit settings', () => {
  const config = normalizeConfig({
    profiles: [],
    toolName: 'ask_vendor',
    maxDepth: 2,
    timeoutMs: 60_000,
    maxOutputChars: 2_000,
    disposeEofGraceMs: 1_000,
    disposeGraceMs: 500,
  })
  assert.deepEqual(config.profiles, [])
  assert.equal(config.toolName, 'ask_vendor')
  assert.equal(config.maxDepth, 2)
  assert.equal(config.timeoutMs, 60_000)
  assert.equal(config.maxOutputChars, 2_000)
  assert.equal(config.disposeEofGraceMs, 1_000)
  assert.equal(config.disposeGraceMs, 500)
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
      sessionOptions: { mode: 'agent' },
    }],
  })
  assert.deepEqual(config.profiles[0]?.sessionOptions, { mode: 'agent' })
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

test('accepts ask for delegation independently of the interactive policy', () => {
  const { profiles } = normalizeConfig({
    profiles: [{ id: 'x', command: 'x', permission: 'ask', sessionPermission: 'reject' }],
  })
  assert.equal(profiles[0]?.permission, 'ask')
  assert.equal(profiles[0]?.sessionPermission, 'reject')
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
    () => normalizeConfig({ profiles: [{ id: 'x', command: 'x', permission: 'sudo' }] }),
    /\.permission must be "reject", "ask", or "allow"/u,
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

test('accepts unlimited and arbitrarily long execution timeouts while rejecting malformed values', () => {
  const unlimited = normalizeConfig({
    timeoutMs: 0,
    sessionTimeoutMs: 0,
    profiles: [{ id: 'x', command: 'x', timeoutMs: 0 }],
  })
  assert.equal(unlimited.timeoutMs, 0)
  assert.equal(unlimited.sessionTimeoutMs, 0)
  assert.equal(unlimited.profiles[0]?.timeoutMs, 0)

  const multiDay = normalizeConfig({
    timeoutMs: 86_400_001,
    sessionTimeoutMs: 3_000_000_000,
    profiles: [{ id: 'x', command: 'x', timeoutMs: 3_000_000_000 }],
  })
  assert.equal(multiDay.timeoutMs, 86_400_001)
  assert.equal(multiDay.sessionTimeoutMs, 3_000_000_000)
  assert.equal(multiDay.profiles[0]?.timeoutMs, 3_000_000_000)

  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'x', command: 'x', timeoutMs: -1 }] }),
    /non-negative safe integer/u,
  )
  assert.throws(
    () => normalizeConfig({ timeoutMs: 1.5 }),
    /non-negative safe integer/u,
  )
  assert.throws(
    () => normalizeConfig({ sessionTimeoutMs: -10 }),
    /non-negative safe integer/u,
  )
  assert.throws(
    () => normalizeConfig({ sessionTimeoutMs: Number.POSITIVE_INFINITY }),
    /non-negative safe integer/u,
  )
})

test('rejects malformed delegation caps and teardown graces', () => {
  assert.throws(() => normalizeConfig({ maxDepth: -1 }), /non-negative safe integer/u)
  assert.throws(() => normalizeConfig({ maxDepth: 1.5 }), /non-negative safe integer/u)
  assert.throws(() => normalizeConfig({ disposeEofGraceMs: 0 }), /positive integer/u)
  assert.throws(() => normalizeConfig({ disposeGraceMs: -5 }), /positive integer/u)
  assert.throws(() => normalizeConfig({ disposeGraceMs: 2_147_483_648 }), /positive integer/u)
  assert.equal(normalizeConfig({ maxDepth: 0 }).maxDepth, 0)
})

test('rejects empty sessionOptions keys or values while allowing empty env values', () => {
  const valid = normalizeConfig({
    profiles: [{ id: 'x', command: 'x', env: { EMPTY_OK: '' }, sessionOptions: { mode: 'auto' } }],
  })
  assert.deepEqual(valid.profiles[0]?.env, { EMPTY_OK: '' })
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'x', command: 'x', sessionOptions: { '': 'auto' } }] }),
    /option ids must be non-empty strings/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'x', command: 'x', sessionOptions: { mode: '  ' } }] }),
    /sessionOptions\.mode must be a non-empty string/u,
  )
})

test('rejects retired configuration keys', () => {
  assert.throws(
    () => normalizeConfig({ rootOnly: true }),
    /rootOnly is not a recognized field/u,
  )
  assert.throws(
    () => normalizeConfig({ deleteRemoteOnReleaseOrArchive: false }),
    /config\.deleteRemoteOnReleaseOrArchive is not a recognized field/u,
  )
})

test('validates sessionIdleTimeoutMs including zero to disable hibernation', () => {
  assert.equal(normalizeConfig({ sessionIdleTimeoutMs: 0 }).sessionIdleTimeoutMs, 0)
  assert.equal(normalizeConfig({ sessionIdleTimeoutMs: 60_000 }).sessionIdleTimeoutMs, 60_000)
  assert.throws(() => normalizeConfig({ sessionIdleTimeoutMs: -1 }), /non-negative safe integer/u)
  assert.throws(() => normalizeConfig({ sessionIdleTimeoutMs: 2_147_483_648 }), /no greater than/u)
})

test('validates per-profile idleTimeoutMs and teardownMode with paired rejection cases', () => {
  const valid = normalizeConfig({
    profiles: [
      { id: 'persistent', command: 'bridge-cli', idleTimeoutMs: 0, teardownMode: 'detach' },
      { id: 'short', command: 'short-cli', idleTimeoutMs: 60_000, teardownMode: 'kill' },
      { id: 'maxed', command: 'max-cli', idleTimeoutMs: 2_147_483_647 },
    ],
  })
  assert.equal(valid.profiles[0]?.idleTimeoutMs, 0)
  assert.equal(valid.profiles[0]?.teardownMode, 'detach')
  assert.equal(valid.profiles[1]?.idleTimeoutMs, 60_000)
  assert.equal(valid.profiles[1]?.teardownMode, 'kill')
  assert.equal(valid.profiles[2]?.idleTimeoutMs, 2_147_483_647)
  assert.equal('teardownMode' in (valid.profiles[2] ?? {}), false)

  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'bad', command: 'x', idleTimeoutMs: -1 }] }),
    /non-negative safe integer/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'bad', command: 'x', idleTimeoutMs: 1.5 }] }),
    /non-negative safe integer/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'bad', command: 'x', idleTimeoutMs: 2_147_483_648 }] }),
    /no greater than/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'bad', command: 'x', idleTimeoutMs: '0' }] }),
    /non-negative safe integer/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'bad', command: 'x', teardownMode: 'ignore' }] }),
    /teardownMode must be "kill" or "detach"/u,
  )
  assert.throws(
    () => normalizeConfig({ profiles: [{ id: 'bad', command: 'x', teardownMode: 123 }] }),
    /teardownMode must be "kill" or "detach"/u,
  )
})

test('accepts boolean sessionOptions values while rejecting other non-string values', () => {
  const valid = normalizeConfig({
    profiles: [{
      id: 'x',
      command: 'x',
      sessionOptions: { mode: 'auto', fast: true, strict: false, flagText: 'true' },
    }],
  })
  assert.deepEqual(valid.profiles[0]?.sessionOptions, {
    mode: 'auto',
    fast: true,
    strict: false,
    flagText: 'true',
  })

  for (const badValue of [123, null, ['a'], { nested: true }, '  ']) {
    assert.throws(
      () => normalizeConfig({
        profiles: [{ id: 'x', command: 'x', sessionOptions: { flag: badValue } }],
      }),
      /sessionOptions\.flag must be a non-empty string or boolean/u,
    )
  }
})

test('validates top-level and per-profile mcpServers', () => {
  const valid = normalizeConfig({
    mcpServers: [
      {
        name: 'local-fs',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
        env: { API_TOKEN: 'secret-global' },
      },
      {
        type: 'http',
        name: 'docs',
        url: 'https://mcp.example.com/v1',
        headers: [{ name: 'Authorization', value: 'Bearer abc' }],
      },
    ],
    profiles: [{
      id: 'codex',
      command: 'fake-codex',
      mcpServers: [
        {
          type: 'stdio',
          name: 'local-fs',
          command: 'node',
          args: ['fs.js'],
          env: [{ name: 'ROOT', value: '/work' }],
        },
        {
          type: 'sse',
          name: 'events',
          url: 'http://127.0.0.1:4100/sse',
          headers: { 'X-Key': '1' },
        },
      ],
    }],
  })
  assert.equal(valid.mcpServers?.length, 2)
  assert.equal(valid.mcpServers?.[0]?.type, 'stdio')
  assert.deepEqual(valid.mcpServers?.[1], {
    type: 'http',
    name: 'docs',
    url: 'https://mcp.example.com/v1',
    headers: { Authorization: 'Bearer abc' },
  })
  assert.deepEqual(valid.profiles[0]?.mcpServers?.[0], {
    type: 'stdio',
    name: 'local-fs',
    command: 'node',
    args: ['fs.js'],
    env: { ROOT: '/work' },
  })
  assert.equal(valid.profiles[0]?.mcpServers?.[1]?.type, 'sse')

  const invalidMcpCases: readonly [unknown, RegExp][] = [
    [[{ name: 'dup', command: 'a' }, { name: 'dup', command: 'b' }], /duplicate/iu],
    [[{ type: 'http', name: 'bad-url', url: 'ftp://example.com' }], /http/iu],
    [[{ type: 'sse', name: 'bad-url', url: 'not-a-url' }], /url/iu],
    [[{ type: 'stdio', name: 'no-cmd', command: '' }], /command/iu],
    [[{ type: 'http', name: 'no-url' }], /url/iu],
    [[{ type: 'acp', name: 'unstable', endpoint: 'http://localhost' }], /stdio.*http.*sse|unsupported/iu],
    [[{ type: 'stdio', name: 'bad-env', command: 'a', env: [{ name: '', value: 'v' }] }], /name/iu],
  ]
  for (const [mcpServers, pattern] of invalidMcpCases) {
    assert.throws(
      () => normalizeConfig({ mcpServers, profiles: [] }),
      pattern,
    )
    assert.throws(
      () => normalizeConfig({ profiles: [{ id: 'p', command: 'p', mcpServers }] }),
      pattern,
    )
  }
})

test('validates delegation as an optional boolean', () => {
  assert.equal(normalizeConfig({}).delegation, undefined)
  assert.equal(normalizeConfig({ delegation: true }).delegation, true)
  assert.equal(normalizeConfig({ delegation: false }).delegation, false)
  for (const bad of ['true', 1, null]) {
    assert.throws(() => normalizeConfig({ delegation: bad }), /boolean/iu)
  }
})

test('validates per-profile autoLoad as an optional boolean', () => {
  const valid = normalizeConfig({
    profiles: [
      { id: 'auto-on', command: 'x', autoLoad: true },
      { id: 'auto-off', command: 'x', autoLoad: false },
      { id: 'auto-default', command: 'x' },
    ],
  })
  assert.equal(valid.profiles[0]?.autoLoad, true)
  assert.equal(valid.profiles[1]?.autoLoad, false)
  assert.equal('autoLoad' in (valid.profiles[2] ?? {}), false)

  for (const bad of ['true', 1, null, {}, []]) {
    assert.throws(
      () => normalizeConfig({ profiles: [{ id: 'bad', command: 'x', autoLoad: bad }] }),
      /autoLoad must be a boolean/u,
    )
  }
})

test('exports PROFILE_KEYS matching accepted profile fields and excludes unknown keys', () => {
  assert.equal(PROFILE_KEYS.has('id'), true)
  assert.equal(PROFILE_KEYS.has('command'), true)
  assert.equal(PROFILE_KEYS.has('mcpServers'), true)
  assert.equal(PROFILE_KEYS.has('idleTimeoutMs'), true)
  assert.equal(PROFILE_KEYS.has('teardownMode'), true)
  assert.equal(PROFILE_KEYS.has('autoLoad'), true)
  assert.equal(PROFILE_KEYS.has('rootOnly'), false)
})
