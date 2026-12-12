import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import { createElement, type ComponentType } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import type { ActivityRow } from '../src/lib/activity.ts'

const appRequire = createRequire(import.meta.url)
const SECTION = 'conversation.session.panel.section'
const ACTIVITY_ICON = 'conversation.session.panel.activity.icon'
const CONFIG_SLOT = 'plugins.bundle.config'
const globals = globalThis as Record<string, unknown>
const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, appRequire)

type Labels = Record<string, string>
type SlotProps = {
  sessionId: string
  useSession: (selector: (s: { running: boolean }) => boolean) => boolean
  t: (key: string, values?: Record<string, unknown>) => string
}

function page(testCase: TestContext) {
  const clock = testCase.mock.timers
  clock.enable({ apis: ['Date', 'setTimeout'], now: 1000000 })
  const doc = Object.assign(new EventTarget(), { hidden: false, baseURI: 'https://host.invalid/harness/' })
  globals.document = doc
  const requests: { url: URL; signal: AbortSignal; resolve: (response: Response) => void }[] = []
  testCase.mock.method(globalThis, 'fetch', (url: URL, options: RequestInit) => {
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.cache, 'no-store')
    assert.equal(url.pathname, '/harness/api/acp-agents/activity')
    return new Promise<Response>(resolve => requests.push({ url, signal: options.signal!, resolve }))
  })
  const slots: { name: string; options: Record<string, unknown>; component: ComponentType<SlotProps> }[] = []
  const translationsByNs: Record<string, Record<string, Labels>> = {}
  const activitySources: { id: string; title: () => string; order?: number; observe: (sessionId: string) => { getSnapshot(): readonly { id: string; status: string; text: string; time?: number }[]; subscribe(listener: () => void): () => void } }[] = []
  let sessionRunning = false
  const sessionListeners = new Set<() => void>()
  const sessionsService = {
    list: {
      getSnapshot: () => ({ byId: { collapsed: { running: sessionRunning } } }),
      subscribe: (listener: () => void) => {
        sessionListeners.add(listener)
        return () => { sessionListeners.delete(listener) }
      },
    },
  }
  const applyCtx = (withSessionActivities = false) => {
    plugin.apply({
      effect: (install: () => unknown) => install(),
      locale: {
        register(ns: string, labels: Record<string, Labels>) { translationsByNs[ns] = labels },
        bind(ns: string) {
          return (key: string, args: Record<string, unknown> = {}) =>
            (translationsByNs[ns]?.zh?.[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(args[name]))
        },
      },
      slots: {
        inject: (name: string, install: () => unknown) => {
          assert.ok(name === SECTION || name === ACTIVITY_ICON || name === CONFIG_SLOT, `unexpected slot ${name}`)
          return install()
        },
        register: (options: Record<string, unknown>, component: ComponentType<SlotProps>) => {
          slots.push({ name: String(options.name), options, component })
        },
      },
      ...(withSessionActivities
        ? {
            inject(deps: readonly string[], callback: (scope: Record<string, unknown>) => void) {
              if (!deps.includes('sessionPanelActivities')) return
              callback({
                effect: (install: () => unknown) => install(),
                get: (name: string) => (name === 'sessions' ? sessionsService : undefined),
                sessionPanelActivities: {
                  register(source: (typeof activitySources)[number]) {
                    activitySources.push(source)
                    return () => {}
                  },
                },
              })
            },
          }
        : {}),
    })
  }
  applyCtx(false)
  const translations = translationsByNs.acpAgents!
  const labels = translations.zh
  let tree: ReactTestRenderer | undefined
  async function unmount() {
    await act(() => tree?.unmount())
    tree = undefined
  }
  testCase.after(async () => {
    await unmount()
    delete globals.document
  })
  return {
    requests, slots, translations, translationsByNs, activitySources, applyCtx, unmount,
    setCollapsedRunning(next: boolean) {
      sessionRunning = next
      for (const listener of sessionListeners) listener()
    },
    get tree() { return tree! },
    async show(sessionId: string, running = false) {
      const props: SlotProps = {
        sessionId, useSession: selector => selector({ running }),
        t: (key, args = {}) => labels[key].replace(/\{(\w+)\}/g, (_, name: string) => String(args[name])),
      }
      const sectionSlot = slots.find(slot => slot.name === SECTION)!
      await act(async () => {
        const element = createElement(sectionSlot.component, props)
        if (tree) tree.update(element)
        else tree = create(element)
      })
    },
    async respond(index: number, rows: unknown[]) {
      await act(async () => requests[index].resolve(Response.json({ rows })))
    },
    async tick(ms: number) { await act(async () => clock.tick(ms)) },
    async visibility(hidden: boolean) {
      doc.hidden = hidden
      await act(async () => { doc.dispatchEvent(new Event('visibilitychange')) })
    },
  }
}

function text(node: ReactTestInstance): string {
  return node.children.map(child => typeof child === 'string' ? child : child.type === 'style' ? '' : text(child)).join(' ')
}

function row(id: string, state: ActivityRow['state']): ActivityRow {
  return { id, state, title: `检查 ${id} 🐳`, profile: 'codex', model: 'astra', startedAt: Date.now() - 62000, toolCalls: 9 }
}

test('the client registers the session panel section and icon when layout is absent and all eight locale contracts match', t => {
  const p = page(t)
  assert.deepEqual(p.slots.map(slot => slot.name), [CONFIG_SLOT, SECTION, ACTIVITY_ICON])
  const section = p.slots.find(slot => slot.name === SECTION)!
  assert.equal(section.options.id, 'acp-activity')
  assert.equal(section.options.order, 210)
  assert.equal((section.options.label as () => string)(), 'ACP 运行详情')
  const icon = p.slots.find(slot => slot.name === ACTIVITY_ICON)!
  assert.equal(icon.options.key, 'acp-activity')
  assert.deepEqual(Object.keys(p.translationsByNs).sort(), ['acpAgents', 'acpSessions', 'acpSettings'])
  for (const bundle of Object.values(p.translationsByNs)) {
    const { en, ...others } = bundle
    assert.deepEqual(Object.keys(bundle).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
    for (const labels of Object.values(others)) {
      assert.deepEqual(Object.keys(labels).sort(), Object.keys(en).sort())
      for (const key of Object.keys(en)) {
        assert.deepEqual((labels[key].match(/\{\w+\}/g) ?? []).sort(), (en[key].match(/\{\w+\}/g) ?? []).sort())
      }
    }
  }
})

test('sessionPanelActivities source reports live delegation statuses and tracks parent running state while panel is collapsed', async t => {
  const p = page(t)
  p.applyCtx(true)
  assert.equal(p.activitySources.length, 1)
  const [source] = p.activitySources
  assert.equal(source.id, 'acp-activity')
  assert.equal(source.order, 210)
  assert.equal(source.title(), 'ACP 运行详情')
  const obs = source.observe('collapsed')
  let notifications = 0
  const release = obs.subscribe(() => { notifications += 1 })
  try {
    assert.deepEqual(obs.getSnapshot(), [])
    assert.equal(p.requests.length, 1)
    await p.respond(0, [])
    p.setCollapsedRunning(true)
    assert.equal(p.requests.length, 2, 'starting the parent turn triggers discovery polling even when the panel is collapsed')
    const now = Date.now()
    const rowA = row('a', 'starting')
    const rowB = row('b', 'running')
    const rowC = { ...row('c', 'completed'), endedAt: now }
    const rowD = { ...row('d', 'timeout'), endedAt: now }
    const rowE = { ...row('e', 'cancelled'), endedAt: now }
    await p.respond(1, [rowA, rowB, rowC, rowD, rowE])
    assert.equal(notifications, 1)
    const snap = obs.getSnapshot()
    assert.equal(obs.getSnapshot(), snap, 'snapshot identity is memoized while rows are unchanged')
    assert.deepEqual(snap, [
      { id: 'a', status: 'running', text: rowA.title, time: rowA.startedAt },
      { id: 'b', status: 'running', text: rowB.title, time: rowB.startedAt },
      { id: 'c', status: 'done', text: rowC.title, time: now },
      { id: 'd', status: 'failed', text: rowD.title, time: now },
      { id: 'e', status: 'canceled', text: rowE.title, time: now },
    ])
  } finally {
    release()
  }
})

test('the footer stays empty for an idle session without valid activity', async t => {
  const p = page(t)
  await p.show('past')
  await p.respond(0, [
    { ...row('broken', 'completed'), title: {} },
    { ...row('broken prompt', 'completed'), prompt: {} },
  ])
  assert.equal(p.tree.toJSON(), null)
  await p.tick(60000)
  assert.equal(p.requests.length, 1, 'empty idle sessions do not poll')
})

test('the menu keeps concurrent same-title runs separate through parent idle and completion', async t => {
  const p = page(t)
  const sessionId = 'α & /?𠮷'
  await p.show(sessionId, true)
  assert.deepEqual(p.requests[0].url.searchParams.getAll('sessionId'), [sessionId])
  const prompt = '核对分帧 🐳\n\n  保留原有缩进和 <原始文本>'
  const first = { ...row('A', 'running'), agentName: 'agent-1', currentTool: 'read file', prompt }
  const second = { ...row('B', 'running'), title: first.title, agentName: 'agent-2', model: 'model B' }
  await p.respond(0, [first, second])
  const heads = () => p.tree.root.findAllByProps({ className: 'acp-card-head' })
  const panel = () => p.tree.root.findByType('dl')
  const click = async (node: ReactTestInstance) => { await act(() => node.props.onClick()) }
  assert.deepEqual(heads().map(node => node.props['aria-expanded']), [false, false])
  assert.match(text(heads()[0]), /agent-1/)
  assert.match(text(heads()[1]), /agent-2/)
  const promptNodes = () => p.tree.root.findAllByProps({ className: 'acp-prompt' })
  assert.equal(p.tree.root.findAllByType('dl').length, 0)
  assert.equal(promptNodes().length, 0)
  await click(heads()[1])
  assert.match(text(panel()), /model B/)
  assert.doesNotMatch(text(panel()), /原始任务/)
  await click(heads()[0])
  assert.match(text(panel()), /原始任务/)
  assert.deepEqual(promptNodes()[0].children, [prompt])
  assert.deepEqual(heads().map(node => node.props['aria-expanded']), [true, false])
  const openId = heads()[0].props['aria-controls']
  assert.equal(p.tree.root.findByProps({ id: openId }).props['aria-labelledby'], heads()[0].props.id)
  for (const value of ['codex', 'astra', 'read file', '9', '1:02']) assert.ok(text(panel()).includes(value), value)
  await p.tick(1000)
  assert.match(text(panel()), /1:03/)
  await p.show(sessionId)
  assert.match(text(panel()), /read file/, 'settling the parent preserves the open card while refreshing')
  const settled = { ...first, state: 'completed', endedAt: Date.now() }
  await p.respond(1, [second, settled])
  assert.equal(heads()[1].props['aria-controls'], openId)
  assert.equal(heads()[1].props['aria-expanded'], true)
  assert.match(text(heads()[1]), /已完成/)
  assert.doesNotMatch(text(panel()), /read file|model B/)
  assert.deepEqual(promptNodes()[0].children, [prompt])
  await p.tick(1000)
  assert.match(text(panel()), /1:03/, 'terminal elapsed time is frozen')
  await click(heads()[1])
  assert.equal(p.tree.root.findAllByType('dl').length, 0)
})

test('earlier tasks follow their history control and a selected task stays open when newer outcomes arrive', async t => {
  const p = page(t)
  await p.show('past', true)
  const states = ['completed', 'cancelled', 'timeout', 'error', 'refusal', 'max-tokens'] as const
  const finished = states.map(state => ({ ...row(state, state), endedAt: Date.now() }))
  await p.respond(0, finished.slice(0, 3))
  const heads = () => p.tree.root.findAllByProps({ className: 'acp-card-head' })
  const earlier = () => p.tree.root.findByProps({ className: 'acp-history' })
  const click = async (node: ReactTestInstance) => { await act(() => node.props.onClick()) }
  await click(heads()[2])
  const openId = heads()[2].props['aria-controls']
  await p.tick(8000)
  await p.respond(1, [...finished.slice(3), ...finished.slice(0, 3)])
  assert.equal(heads().length, 6)
  assert.equal(heads()[5].props['aria-controls'], openId)
  assert.equal(heads()[5].props['aria-expanded'], true)
  await click(earlier())
  assert.equal(heads().length, 3)
  assert.equal(earlier().props['aria-expanded'], false)
  await click(earlier())
  assert.equal(heads().length, 6)
  assert.equal(p.tree.root.findAllByType('button')[3], earlier())
  assert.equal(p.tree.root.findAllByType('dl').length, 0)
  for (const state of ['已完成', '已取消', '已超时', '失败', '已拒绝', '已达 token 上限']) assert.match(text(p.tree.root), new RegExp(state))
})

test('pre-publication duplicates can be distinguished and switching sessions clears disclosures', async t => {
  const p = page(t)
  const a = row('call-A', 'starting')
  const b = { ...a, id: 'call-B' }
  await p.show('one')
  await p.respond(0, [a, b, { ...a, id: 'invalid', agentName: {} }])
  const heads = () => p.tree.root.findAllByProps({ className: 'acp-card-head' })
  assert.equal(heads().length, 2)
  assert.match(text(heads()[1]), /call-B/)
  await act(() => heads()[0].props.onClick())
  await p.show('two')
  await p.respond(1, [a])
  assert.equal(heads()[0].props['aria-expanded'], false)
})

test('ending the parent turn during discovery refetches once to pick up a late background call', async t => {
  const p = page(t)
  await p.show('parent', true)
  await p.show('parent', false)
  assert.equal(p.requests.length, 1)
  assert.equal(p.requests[0].signal.aborted, false)
  await p.respond(0, [])
  assert.equal(p.requests.length, 2)
  await p.respond(1, [row('late', 'running')])
  assert.match(text(p.tree.root.findByType('li')), /late/)
  await p.tick(2500)
  assert.equal(p.requests.length, 3)
})

test('an idle session retries a failed first read, restores history, then stops polling', async t => {
  const p = page(t)
  await p.show('past')
  await act(async () => p.requests[0].resolve(new Response(null, { status: 503 })))
  await p.tick(8000)
  assert.equal(p.requests.length, 2, 'the first failure is retried')
  await act(async () => p.requests[1].resolve(new Response(null, { status: 503 })))
  await p.tick(8000)
  assert.equal(p.requests.length, 2, 'consecutive failures back off')
  await p.tick(8000)
  assert.equal(p.requests.length, 3)
  await p.respond(2, [{ ...row('past job', 'completed'), endedAt: Date.now() - 60000 }])
  assert.match(text(p.tree.root.findByType('li')), /past job/)
  await p.tick(60000)
  assert.equal(p.requests.length, 3)
})

test('a temporarily unavailable background call retries and an access denial clears its rows', async t => {
  const p = page(t)
  await p.show('background')
  await p.respond(0, [row('active', 'running')])
  await p.tick(2500)
  await act(async () => p.requests[1].resolve(new Response(null, { status: 503 })))
  assert.match(text(p.tree.root.findByType('li')), /进行中/, 'transient failure preserves the card')
  await p.tick(8000)
  await p.respond(2, [row('active', 'running')])
  assert.match(text(p.tree.root.findByType('li')), /进行中/)
  await p.tick(2500)
  await act(async () => p.requests[3].resolve(new Response(null, { status: 403 })))
  assert.equal(p.tree.toJSON(), null)
  await p.tick(60000)
  assert.equal(p.requests.length, 4)
})

test('session switches, hidden pages and unmounts abort pending work and discard stale responses', async t => {
  const p = page(t)
  await p.show('one')
  await p.show('two')
  assert.ok(p.requests[0].signal.aborted)
  await p.respond(0, [row('stale', 'running')])
  assert.equal(p.tree.toJSON(), null)
  await p.visibility(true)
  assert.ok(p.requests[1].signal.aborted)
  await p.respond(1, [row('also stale', 'running')])
  await p.tick(60000)
  assert.equal(p.tree.toJSON(), null)
  assert.equal(p.requests.length, 2)
  await p.visibility(false)
  const history = { ...row('finished', 'completed'), endedAt: Date.now() - 45000 }
  await p.respond(2, [history])
  assert.match(text(p.tree.root.findByType('li')), /finished/)
  await p.show('three')
  await p.unmount()
  assert.ok(p.requests[3].signal.aborted)
  await p.visibility(true)
  await p.visibility(false)
  assert.equal(p.requests.length, 4)
})
