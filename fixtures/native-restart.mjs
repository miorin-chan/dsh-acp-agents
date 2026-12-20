// Run with Node after building. Three fresh processes share only disposable on-disk DSH state.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpSessionManager } from '../lib/session-manager.js'
import { normalizeConfig } from '../lib/config.js'
import { registerSessionRoutes, SESSION_API_PREFIX } from '../lib/session-routes.js'
import { conversationDomain } from '../lib/session-schema.js'
import { buildHandoff } from '../lib/session-handoff.js'
import en from '../locale/en.json' with { type: 'json' }

const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE, DSH_HOME } = process.env
assert.ok(DSH_INSTALL_DIR && DSH_NODE_EXECUTABLE, 'Run inside DSH with its installation and runtime available')
const phase = process.argv[2]
if (!phase) {
  const base = realpathSync(tmpdir())
  const root = mkdtempSync(join(base, 'acp-handoff-'))
  try {
    for (const step of ['import', 'continue', 'reopen']) {
      execFileSync(DSH_NODE_EXECUTABLE, [fileURLToPath(import.meta.url), step], {
        timeout: 20000, cwd: root, stdio: 'inherit',
        env: { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE, DSH_HOME: root, ELECTRON_RUN_AS_NODE: '1' },
      })
    }
  } finally {
    assert.equal(dirname(realpathSync(root)), base)
    assert.equal(realpathSync(root), root)
    rmSync(root, { recursive: true })
  }
} else {
  assert.equal(process.cwd(), DSH_HOME)
  assert.match(DSH_HOME, /acp-handoff-\w+$/)
  await run(DSH_HOME)
}

async function run(root) {
  const require = createRequire(join(DSH_INSTALL_DIR, 'package.json'))
  const { Context } = require('@deepseek-ai/cordis')
  const { LlmAdapter } = require('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  const source = join(root, 'source')
  const target = join(root, 'target')
  const record = {
    id: 'acp-source', profileId: 'external', profileLabel: 'External', cwd: source, acpSessionId: 'PRIVATE-vendor',
    status: 'idle', revision: 12, createdAt: 1, updatedAt: 12, title: 'Fix export', configOptions: [],
    entries: [
      { kind: 'user', text: 'Fix export', endedAt: 5, stopReason: 'end_turn' },
      { kind: 'assistant', text: 'Inspecting dates', streaming: false },
      { kind: 'user', text: 'Keep API', steered: true },
      { kind: 'tool', title: 'Edit', toolKind: 'edit', toolCallId: 'old', status: 'completed',
        diffs: [{ path: 'parser.ts', oldText: 'PRIVATE-before', newText: 'PRIVATE-after' }] },
      { kind: 'assistant', text: 'Handled empty dates', streaming: false },
      { kind: 'wake', source: 'ci', summary: 'Check export', endedAt: 10, stopReason: 'cancelled' },
      { kind: 'permission', requestId: 'old', title: 'Execute', command: 'PRIVATE-command', status: 'selected',
        options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_always' }], selectedOptionId: 'yes' },
      { kind: 'tool', title: 'Check', toolKind: 'execute', toolCallId: 'old', command: 'PRIVATE-command',
        status: 'failed', exitCode: 1, output: 'PRIVATE-log' },
      { kind: 'plan', entries: [{ status: 'pending', content: 'Check timezone case' }] },
      { kind: 'assistant', text: 'Retrying', streaming: false },
      { kind: 'user', text: 'Recheck', endedAt: 12, stopReason: 'end_turn' },
      { kind: 'tool', title: 'Check', toolKind: 'execute', toolCallId: 'old', status: 'failed' },
    ].map((entry, i) => ({ ...entry, id: `entry-${i}`, at: i + 1 })),
  }
  const calls = []
  let guarded = 0
  let executed = 0
  const expected = 'Keep API | Check timezone case | parser.ts'
  class LocalAdapter extends LlmAdapter {
    async *stream(options) {
      calls.push(options)
      const history = options.messages.find(m => m.role === 'assistant').content[0].text
      const reply = [/Keep API/, /Check timezone case/, /parser\.ts/].map(re => history.match(re)?.[0]).join(' | ')
      const block = calls.length === 2
        ? { type: 'tool-call', id: 'new', name: 'execute', arguments: '{}' }
        : { type: 'text', text: calls.length === 1 ? reply : 'Denied by target' }
      yield { type: 'block-start', blockType: block.type, index: 0 }
      yield block.type === 'text' ? { type: 'text-delta', index: 0, text: block.text }
        : { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: block.type === 'text' ? 'stop' : 'tool-calls' } }
    }
  }
  let manager
  try {
    const configs = {
      'session-persistence-jsonl': { root: join(root, 'sessions') }, 'storage-json': { root: join(root, 'store') },
      'storage-domain': { backend: 'json' }, 'session-title': { fallbackMaxWords: 10, fallbackMaxBytes: 60, maxTitleBytes: 80 },
    }
    for (const name of ['session-store', 'session-persistence-jsonl', 'session-data-persisted', 'session-projection',
      'storage', 'storage-json', 'storage-domain', 'workspace', 'agent', 'llm', 'system-prompt', 'tools',
      'tool-registry-native', 'agent-loop', 'session-title', 'session-query', 'client-connection']) {
      const plugin = require(`@deepseek-ai/dsh-${name}`)
      await ctx.plugin(plugin.default ?? plugin, configs[name] ?? {})
    }
    ctx.llm.registerAdapter(['local'], new LocalAdapter())
    ctx.tools.register({ name: 'execute', description: 'Inert test probe', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] }, async execute() { executed++; return 'unexpected' } })
    ctx.tools.guard(() => { guarded++; return 'target policy denies execution' })
    if (phase === 'import') {
      mkdirSync(source)
      mkdirSync(target)
      await ctx.workspaceRegistry.create(source)
      await ctx.workspaceRegistry.create(target)
      const domain = await ctx.storageDomain.open(conversationDomain)
      await domain.table('conversations').put(record.id, record)
      await domain.close()
    }
    const all = ctx.workspaceRegistry.list()
    const workspace = all.find(w => w.path === target)
    assert.ok(workspace)
    assert.deepEqual(all.find(w => w.path === source).sessionIds, [])
    manager = new AcpSessionManager(ctx, normalizeConfig({ profiles: [] }), () => { throw Error('unexpected ACP launch') })
    await manager.open()
    const view = manager.conversation(record.id)
    assert.deepEqual(view.entries, record.entries)
    const { text } = buildHandoff(view, 'summary', (key, params) =>
      en.session[key].replace(/\{(\w+)\}/g, (_, name) => String(params?.[name])))
    assert.match(text, /#1 .*Keep API.*parser\.ts.*#2 .*cancelled.*allow_always.*Check timezone case.*#3 .*Recheck.*failed/s)
    if (phase === 'import') {
      registerSessionRoutes(ctx, manager, Promise.resolve())
      const route = ctx.connection.createSharedFetchHandler('/api')
      const request = new Request(`http://fixture.local${SESSION_API_PREFIX}/handoff`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: record.id, revision: view.revision, text, level: 'summary', confirmed: true,
          workspaceId: workspace.id, workspacePath: workspace.path }),
      })
      const post = kind => route.fetch(request.clone(), ctx.connection.createPeer({ principal: { kind } }))
      assert.equal((await post('guest')).status, 403)
      assert.deepEqual(workspace.sessionIds, [])
      const response = await post('owner')
      const result = await response.json()
      assert.equal(result.ok && result.attached, true, JSON.stringify(result))
      assert.deepEqual(workspace.sessionIds, [result.id])
      assert.equal(ctx.agents.get(result.id), undefined)
    }
    assert.equal(workspace.sessionIds.length, 1)
    const [id] = workspace.sessionIds
    // The native Session controller first observes a cold Session with all projections.
    {
      using observation = await ctx.sessionQuery.observeSession(id)
      assert.equal(observation.header.id, id)
      assert.equal(observation.header.cwd, target)
      assert.ok(observation.projections)
      assert.match(JSON.stringify(observation.projections.values), /ACP · Fix export/)
    }
    const data = await ctx.sessionData.open(id, { mode: 'read' })
    assert.equal(data.header.cwd, target)
    assert.equal(data.header.parentSession, undefined)
    assert.equal(data.header.isSeeded, false)
    const events = data.snapshotEvents()
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE/)
    assert.match(events.find(e => e.type === 'user/message').data.content[0].text, /acp-source/)
    assert.equal(events.find(e => e.type === 'assistant/message').data.message.content[0].text, '```text\n' + text + '\n```')
    if (phase === 'reopen') {
      assert.deepEqual(events.filter(e => e.type === 'tool/call').map(e => e.data.callId), ['new'])
      assert.equal(events.find(e => e.type === 'tool/result').data.message.isError, true)
      assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), Array(3).fill('completed'))
      assert.ok(events.some(e => e.type === 'assistant/message' && e.data.message.content[0].text === expected))
    } else {
      assert.ok(!events.some(e => /^(tool|request|model|agent\/inbox|permission)\//.test(e.type)))
    }
    if (phase === 'continue') {
      // The ACP manager is no longer available when the new conversation runs.
      await manager.dispose()
      manager = undefined
      const handle = await ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'local', model: 'native' } })
      try {
        const { agent } = handle
        await agent.whenIdle()
        assert.deepEqual([calls.length, guarded, executed], [0, 0, 0])
        const ask = async text => {
          agent.followup({ id: crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
          await agent.whenIdle()
          const end = agent.session.snapshotEvents().filter(e => e.type === 'turn/end').at(-1)
          assert.deepEqual(end.data.reason, { kind: 'completed' })
          return agent.session.deriveMessages().at(-1).content[0].text
        }
        assert.equal(await ask('Which constraint, pending item and file?'), expected)
        assert.deepEqual([calls.length, guarded, executed], [1, 0, 0])
        assert.equal(calls[0].model, 'native')
        assert.deepEqual(calls[0].tools.map(t => t.name), ['execute'])
        assert.equal(await ask('Request a fresh test probe'), 'Denied by target')
        assert.match(JSON.stringify(calls[2].messages.at(-1)), /target policy denies execution/)
        assert.deepEqual([calls.length, guarded, executed], [3, 1, 0])
      } finally { await handle.dispose() }
    } else assert.deepEqual([calls.length, guarded, executed], [0, 0, 0])
    if (manager) assert.deepEqual(manager.conversation(record.id), view)
    console.log(phase, { id, requests: calls.length, guarded, executed })
  } finally {
    await manager?.dispose()
    await ctx.fiber.dispose()
  }
}
