// Run with Node after building. Each scenario shares only disposable on-disk state across fresh processes.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AcpSessionManager } from '../lib/dsh/sessions/manager.js'
import { normalizeConfig } from '../lib/acp-client.js'
import { registerSessionRoutes, SESSION_API_PREFIX } from '../lib/dsh/sessions/routes.js'
import { conversationDomain } from '../lib/dsh/sessions/schema.js'
import { buildHandoff } from '../lib/session-handoff.js'
import { commitTakeover } from '../lib/native-handoff.js'
import en from '../locale/en.json' with { type: 'json' }

const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE, DSH_HOME } = process.env
assert.ok(DSH_INSTALL_DIR && DSH_NODE_EXECUTABLE, 'Run inside DSH with its installation and runtime available')
const [phase, scenario] = process.argv.slice(2)
const mode = scenario === 'interrupted' ? 'takeover' : scenario
const sourceId = '774c33b6-09d9-473c-9699-f0f6607b8b18'
const interruptedAfterFlush = 86
if (!phase) {
  const base = realpathSync(tmpdir())
  for (const scenario of ['copy', 'takeover', 'interrupted']) {
    const root = mkdtempSync(join(base, 'acp-handoff-'))
    try {
      const steps = scenario === 'interrupted' ? ['import', 'recover', 'continue', 'reopen'] : ['import', 'continue', 'reopen']
      for (const step of steps) {
        const child = spawnSync(DSH_NODE_EXECUTABLE, [fileURLToPath(import.meta.url), step, scenario], {
          timeout: 20000, cwd: root, stdio: 'inherit',
          env: { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE, DSH_HOME: root, ELECTRON_RUN_AS_NODE: '1' },
        })
        if (child.error) throw child.error
        const interrupted = scenario === 'interrupted' && step === 'import'
        assert.equal(child.status, interrupted ? interruptedAfterFlush : 0, `${scenario} ${step}`)
      }
    } finally {
      assert.equal(dirname(realpathSync(root)), base)
      assert.equal(realpathSync(root), root)
      rmSync(root, { recursive: true })
    }
  }
} else {
  assert.equal(process.cwd(), DSH_HOME)
  assert.match(DSH_HOME, /acp-handoff-\w+$/)
  await run(DSH_HOME)
}

function messageText(message) {
  return message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

function checkHistory(events, preview) {
  const starts = events.filter(e => e.type === 'turn/start')
  const ends = events.filter(e => e.type === 'turn/end')
  const turns = phase === 'reopen' ? [1, 2, 3, 4, 5] : [1, 2, 3]
  assert.deepEqual(starts.map(e => e.data.turn), turns)
  assert.deepEqual(ends.map(e => e.data.turn), turns)
  assert.deepEqual(ends.map(e => e.data.reason.kind), turns.map(n => n === 2 ? 'aborted' : 'completed'))
  // The next live followup queues inbox events before turn four starts.
  const imported = events.slice(0, events.indexOf(ends[2]) + 1)
  assert.ok(!imported.some(e => /^(request|model|agent\/inbox|permission|approval)\//.test(e.type)))
  const messages = imported.flatMap(e => {
    if (e.type === 'user/message') return [e.data]
    if (e.type === 'assistant/message' || e.type === 'tool/result') return [e.data.message]
    return []
  })
  const humans = starts.slice(0, 3).map((start, i) => events.slice(events.indexOf(start), events.indexOf(ends[i]))
    .filter(e => e.type === 'user/message' && e.data.source.kind === 'user').map(e => messageText(e.data)))
  assert.deepEqual(humans, [['Fix export', 'Keep API'], [], ['Recheck']])
  const activity = kind => messages.find(m => m.role === 'user' && m.source.kind === 'acp-handoff' && m.source.activity === kind)
  const provenance = activity('origin').source
  assert.equal(provenance.origin.id, sourceId)
  assert.equal(provenance.origin.mode, mode)
  assert.equal(messageText(activity('origin')), `${preview.notice}\nACP · external · ${sourceId}`)
  assert.deepEqual(provenance.turns, preview.turns.map(({ heading, rows, ...facts }) => facts))
  assert.deepEqual(provenance.turns.map(turn => turn.anchorId), ['entry-0', 'entry-5', 'entry-10'])
  assert.match(messageText(activity('wake')), /Check export/)
  assert.match(messageText(activity('permission')), /allow_always/)
  assert.match(messageText(activity('plan')), /Check timezone case/)
  const reply = messages.find(m => m.role === 'assistant' && messageText(m).includes('Handled empty dates'))
  assert.ok(reply)

  // All three ACP calls reused the same vendor id. Native history must pair each result independently.
  const calls = imported.filter(e => e.type === 'tool/call').map(e => e.data)
  const results = imported.filter(e => e.type === 'tool/result').map(e => e.data)
  assert.deepEqual(calls.map(c => c.turn), [1, 2, 3])
  assert.equal(new Set(calls.map(c => c.callId)).size, 3)
  const selectedTools = preview.turns.flatMap(turn => turn.rows.filter(row => row.kind === 'tool'))
  assert.deepEqual(results.map(r => r.meta), selectedTools.map(row => ({ ...row.tool, count: row.weight, files: row.files })))
  assert.deepEqual(results.map(r => !!r.message.isError), [false, true, true])
  for (const [i, call] of calls.entries()) {
    assert.equal(call.name, 'acp_history')
    const { turn, step, message } = results[i]
    assert.deepEqual([turn, step, message.toolCallId], [call.turn, call.step, call.callId])
    const previous = messages[messages.indexOf(message) - 1]
    assert.equal(previous.role, 'assistant')
    assert.ok(previous.content.some(b => b.type === 'tool-call' && b.id === call.callId && b.name === call.name))
  }
  assert.ok(messages.indexOf(results[0].message) < messages.indexOf(reply))
  return messages
}

async function run(root) {
  const require = createRequire(join(DSH_INSTALL_DIR, 'package.json'))
  const { Context } = require('@deepseek-ai/cordis')
  const { LlmAdapter } = require('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  const source = join(root, 'source')
  const other = join(root, 'other')
  const target = mode === 'copy' ? other : source
  const record = {
    id: sourceId, profileId: 'external', profileLabel: 'External', cwd: source, acpSessionId: 'PRIVATE-vendor',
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
      const recalled = [
        [m => m.role === 'user' && m.source.kind === 'user', /Keep API/],
        [m => m.source.activity === 'plan', /Check timezone case/],
        [m => m.role === 'tool', /parser\.ts/],
      ]
      const reply = recalled.map(([matches, re]) => options.messages.filter(matches).map(messageText)
        .join('\n').match(re)?.[0]).join(' | ')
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
      mkdirSync(other)
      record.workspaceId = (await ctx.workspaceRegistry.create(source)).id
      await ctx.workspaceRegistry.create(other)
      const domain = await ctx.storageDomain.open(conversationDomain)
      await domain.table('conversations').put(record.id, record)
      await domain.close()
    }
    const all = ctx.workspaceRegistry.list()
    const mainDir = w => ctx.workspaceRegistry.environments.mainDirectory(w.defaultEnvironmentId)
    const workspace = all.find(w => mainDir(w) === target)
    assert.ok(workspace)
    const unused = all.find(w => mainDir(w) !== target)
    assert.deepEqual(unused.sessionIds, [])
    // The continuation Host has no ACP session manager or routes, even during startup.
    let view
    if (phase !== 'continue') {
      manager = new AcpSessionManager(ctx, normalizeConfig({ profiles: [] }), () => { throw Error('unexpected ACP launch') })
      await manager.open()
      view = manager.conversation(record.id)
      assert.deepEqual(view.entries, record.entries)
      assert.equal(view.workspaceId, all.find(w => mainDir(w) === source).id)
    }
    const preview = buildHandoff(record, 'summary', (key, params) =>
      en.session[key].replace(/\{(\w+)\}/g, (_, name) => String(params?.[name])))
    assert.equal(preview.turns.length, 3)
    if (phase === 'import' || phase === 'recover') {
      registerSessionRoutes(ctx, manager, Promise.resolve())
      const route = ctx.connection.createSharedFetchHandler('/api')
      const confirmation = { mode, id: record.id, revision: record.revision, turns: preview.turns, notice: preview.notice,
        level: 'summary', locale: 'en', confirmed: true, workspaceId: workspace.id, workspacePath: mainDir(workspace) }
      const post = (kind, input) => route.fetch(new Request(`http://fixture.local${SESSION_API_PREFIX}/transfer`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }), ctx.connection.createPeer({ principal: { kind } }))
      assert.equal((await post('guest', confirmation)).status, 403)
      assert.deepEqual(workspace.sessionIds, [])
      let input = confirmation
      if (phase === 'import') {
        assert.deepEqual(await ctx.sessionPersistence.list(), [])
        assert.equal(view.takeover, undefined)
        if (mode === 'takeover') {
          const denied = await post('owner', { ...confirmation, workspaceId: unused.id, workspacePath: mainDir(unused) })
          assert.equal((await denied.json()).error.code, 'invalid-workspace')
          assert.deepEqual(await ctx.sessionPersistence.list(), [])
        }
        if (scenario === 'interrupted') {
          // AgentLoop announces creation synchronously after flushing the constructor seed. Exit the
          // disposable Host here, before either workspace attachment or completion can be recorded.
          ctx.on('session/created', session => {
            const op = manager.conversation(sourceId).takeover
            assert.equal(op.phase, 'pending')
            assert.equal(session.id, op.targetId)
            assert.equal(session.id, `session-${sourceId}`)
            assert.deepEqual(workspace.sessionIds, [])
            assert.deepEqual([calls.length, guarded, executed], [0, 0, 0])
            console.log(mode, 'interrupted after flush', session.id)
            process.exit(interruptedAfterFlush)
          })
        }
      } else {
        assert.equal(view.takeover.phase, 'pending')
        assert.equal(view.takeover.targetId, `session-${sourceId}`)
        assert.equal((await ctx.sessionPersistence.list()).length, 1)
        input = { mode: 'retry', id: sourceId, operationId: view.takeover.operationId, confirmed: true }
        const cancel = await post('owner', { ...input, mode: 'cancel' })
        assert.equal((await cancel.json()).error.code, 'takeover-conflict')
      }
      const result = await (await post('owner', input)).json()
      assert.equal(result.ok && result.attached, true, JSON.stringify(result))
      if (mode === 'takeover') {
        assert.equal(result.id, `session-${sourceId}`)
        assert.deepEqual(await (await post('owner', confirmation)).json(), result)
        if (phase === 'recover') assert.deepEqual(await (await post('owner', input)).json(), result)
        view = manager.conversation(sourceId)
      }
      assert.deepEqual(workspace.sessionIds, [result.id])
      assert.equal(ctx.agents.get(result.id), undefined)
    }
    assert.equal(workspace.sessionIds.length, 1)
    const [id] = workspace.sessionIds
    assert.deepEqual((await ctx.sessionPersistence.list()).map(item => item.header.id), [id])
    if (mode === 'takeover' && manager) {
      assert.equal(view.takeover.phase, 'complete')
      assert.equal(view.takeover.targetId, id)
      assert.equal(view.takeover.revision, record.revision)
      assert.deepEqual(view.entries, record.entries)
      await assert.rejects(manager.act({ action: 'prompt', id: sourceId, text: 'Stale ACP input' }), /read-only/)
    } else assert.equal(view?.takeover, undefined)
    // The native Session controller first observes a cold Session with all projections.
    {
      using observation = await ctx.sessionQuery.observeSession(id)
      assert.equal(observation.header.id, id)
      assert.equal(observation.header.cwd, target)
      assert.ok(observation.projections)
      const title = mode === 'copy' ? 'ACP · Fix export' : 'Fix export'
      assert.ok(JSON.stringify(observation.projections.values).includes(JSON.stringify(title)))
    }
    const data = await ctx.sessionData.open(id, { mode: 'read' })
    assert.equal(data.header.cwd, target)
    assert.equal(data.header.parentSession, undefined)
    assert.equal(data.header.isSeeded, false)
    const events = await data.readEvents()
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE|Inspecting dates|Retrying/)
    const history = checkHistory(events, preview)
    if (mode === 'takeover') {
      const origin = history.find(m => m.source.activity === 'origin').source.origin
      if (manager) assert.equal(origin.operationId, view.takeover.operationId)
      assert.equal(origin.workspaceId, workspace.id)
      assert.equal(origin.targetId, id)
    }
    if (phase === 'reopen') {
      if (mode === 'takeover') {
        // Even if a receipt was lost, rechecking this operation must leave both later native turns intact.
        const sourceView = { ...view, revision: view.takeover.revision }
        const result = await commitTakeover(ctx, sourceView, view.takeover, new AbortController().signal)
        assert.deepEqual(result, { ok: true, id, attached: true })
        const reopened = await ctx.sessionData.open(id, { mode: 'read' })
        assert.deepEqual(await reopened.readEvents(), events)
      }
      const fresh = events.filter(e => e.type === 'tool/call' && e.data.turn > 3)
      assert.deepEqual(fresh.map(e => [e.data.turn, e.data.callId, e.data.name]), [[5, 'new', 'execute']])
      const denied = events.find(e => e.type === 'tool/result' && e.data.message.toolCallId === 'new')
      assert.equal(denied.data.message.isError, true)
      assert.match(messageText(denied.data.message), /target policy denies execution/)
      assert.ok(events.some(e => e.type === 'assistant/message' && e.data.message.content[0].text === expected))
    }
    if (phase === 'continue') {
      assert.equal(manager, undefined)
      const handle = await ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'local', model: 'native' } })
      try {
        const { agent } = handle
        await agent.whenIdle()
        assert.deepEqual([calls.length, guarded, executed], [0, 0, 0])
        const ask = async text => {
          agent.followup({ id: crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
          await agent.whenIdle()
          const end = (await agent.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)
          assert.deepEqual(end.data.reason, { kind: 'completed' })
          return agent.session.deriveMessages().at(-1).content[0].text
        }
        assert.equal(await ask('Which constraint, pending item and file?'), expected)
        assert.deepEqual([calls.length, guarded, executed], [1, 0, 0])
        assert.equal(calls[0].model, 'native')
        assert.deepEqual(calls[0].tools.map(t => t.name), ['execute'])
        const replay = calls[0].messages.filter(m => m.role !== 'system' && m.role !== 'developer')
        assert.deepEqual(replay.slice(0, -1), history)
        assert.equal(messageText(replay.at(-1)), 'Which constraint, pending item and file?')
        assert.equal(await ask('Request a fresh test probe'), 'Denied by target')
        assert.match(JSON.stringify(calls[2].messages.at(-1)), /target policy denies execution/)
        assert.deepEqual([calls.length, guarded, executed], [3, 1, 0])
      } finally { await handle.dispose() }
    } else assert.deepEqual([calls.length, guarded, executed], [0, 0, 0])
    if (manager) assert.deepEqual(manager.conversation(record.id), view)
    console.log(scenario, phase, { id, requests: calls.length, guarded, executed })
  } finally {
    await manager?.dispose()
    await ctx.fiber.dispose()
  }
}
