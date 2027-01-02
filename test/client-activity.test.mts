import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test, { type TestContext } from 'node:test'
import {
  assertEightLocaleParity,
  createObservableSource,
  createTestContext,
  installDomEnvironment,
} from '@miorin/dsh-plugin-test-kit'
import { act, createElement, type ComponentType } from 'react'
import type { Root } from 'react-dom/client'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'
import type { ActivityRow } from '../src/lib/activity.ts'
import { toUrl } from './sse-mock.mts'

const appRequire = createRequire(import.meta.url)
const ACTIVITY_CONTENT = 'conversation.session.panel.activity.item.content'
const ACTIVITY_ICON = 'conversation.session.panel.activity.icon'
const CONFIG_SLOT = 'plugins.bundle.config'
const TOOL_VIEW_SLOT = 'tool.call.toolview'
const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, appRequire)
const dom = installDomEnvironment({ fromUrl: import.meta.url, html: '<body></body>', url: 'https://host.invalid/harness/' })
const { document } = dom
const { createRoot } = await import('react-dom/client')

type ContentSlotProps = {
  sessionId: string
  itemId: string
  t: (key: string, values?: Record<string, unknown>) => string
}
type ProjectedItem = {
  id: string
  status: string
  text: string
  time?: number
  weight?: number
  action?: { kind: string }
  details?: {
    title?: string | null
    statusText?: string
    description?: readonly string[]
    usage?: { durationMs?: number }
  }
}

function page(testCase: TestContext, withSessionActivities = true) {
  const clock = testCase.mock.timers
  clock.enable({ apis: ['Date', 'setTimeout'], now: 1000000 })
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  document.body.innerHTML = '<div id="root"></div>'
  const container = document.querySelector('#root')!
  const requests: { url: URL; signal: AbortSignal; resolve: (response: Response) => void }[] = []
  testCase.mock.method(globalThis, 'fetch', (rawInput: string | URL | Request, options: RequestInit) => {
    const url = toUrl(rawInput)
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.cache, 'no-store')
    assert.equal(url.pathname, '/harness/api/acp-agents/activity')
    return new Promise<Response>(resolve => requests.push({ url, signal: options.signal!, resolve }))
  })
  const slots: { name: string; options: Record<string, unknown>; component: ComponentType<ContentSlotProps> }[] = []
  const activitySources: {
    id: string
    title: () => string
    order?: number
    observe: (sessionId: string) => {
      getSnapshot(): readonly ProjectedItem[]
      subscribe(listener: () => void): () => void
    }
  }[] = []
  const runningBySession = new Map<string, boolean>()
  const sessionsList = createObservableSource<{ byId: Record<string, { running: boolean }> }>({ byId: {} })
  const sessionsService = {
    list: {
      getSnapshot: () => sessionsList.getSnapshot(),
      subscribe: (listener: () => void) => sessionsList.subscribe(listener),
    },
  }
  const ctx = createTestContext({
    activeLocale: 'zh',
    services: withSessionActivities
      ? {
          sessions: sessionsService,
          sessionPanelActivities: {
            register(source: (typeof activitySources)[number]) {
              activitySources.push(source)
              return () => {}
            },
          },
        }
      : {},
  })
  const origSlotInject = ctx.slots.inject
  ctx.slots.inject = (name: string, install: () => unknown) => {
    assert.ok(
      name === ACTIVITY_CONTENT || name === ACTIVITY_ICON || name === CONFIG_SLOT || name === TOOL_VIEW_SLOT,
      `unexpected slot ${name}`,
    )
    return origSlotInject(name, install as () => void | (() => void))
  }
  const origSlotRegister = ctx.slots.register
  ctx.slots.register = (<P extends Record<string, unknown>>(options: { name: string } & Record<string, unknown>, component: (props: P) => unknown) => {
    slots.push({ name: String(options.name), options, component: component as unknown as ComponentType<ContentSlotProps> })
    return origSlotRegister(options, component)
  }) as typeof ctx.slots.register
  const applyCtx = (_includeActivities: boolean) => {
    plugin.apply(ctx)
  }
  applyCtx(withSessionActivities)
  const translations = ctx.locale.getNamespace('acpAgents')!
  let root: Root | undefined
  const releases: (() => void)[] = []
  async function unmount() {
    if (root !== undefined) {
      const current = root
      root = undefined
      await act(async () => { current.unmount() })
    }
  }
  testCase.after(async () => {
    for (const release of releases.splice(0)) release()
    await unmount()
    ctx.disposeSync()
    Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  })
  return {
    requests, slots, translations, ctx, activitySources, applyCtx, unmount, container,
    setSessionRunning(sessionId: string, next: boolean) {
      runningBySession.set(sessionId, next)
      sessionsList.set({
        byId: Object.fromEntries([...runningBySession.entries()].map(([id, running]) => [id, { running }])),
      })
    },
    setLocale(next: 'zh' | 'en') {
      ctx.locale.setLocale(next)
    },
    observe(sessionId: string, onChange: () => void = () => {}) {
      const obs = activitySources[0]!.observe(sessionId)
      const off = obs.subscribe(onChange)
      releases.push(off)
      return {
        getSnapshot: () => obs.getSnapshot(),
        release: () => {
          off()
          const idx = releases.indexOf(off)
          if (idx >= 0) releases.splice(idx, 1)
        },
      }
    },
    async showDrawer(sessionId: string, itemId: string) {
      const labels = translations[ctx.locale.getSnapshot().active]!
      const props: ContentSlotProps = {
        sessionId,
        itemId,
        t: (key, args = {}) => labels[key]!.replace(/\{(\w+)\}/g, (_, name: string) => String(args[name])),
      }
      const contentSlot = slots.find(slot => slot.name === ACTIVITY_CONTENT)!
      await act(async () => {
        if (root === undefined) root = createRoot(container)
        root.render(createElement(contentSlot.component, props))
      })
    },
    async respond(index: number, rows: unknown[]) {
      await act(async () => { requests[index]!.resolve(Response.json({ rows })) })
    },
    async tick(ms: number) { await act(async () => { clock.tick(ms) }) },
    async visibility(hidden: boolean) {
      Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
      await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange')) })
    },
  }
}

function row(id: string, state: ActivityRow['state']): ActivityRow {
  return { id, state, title: `检查 ${id} 🐳`, profile: 'codex', model: 'astra', startedAt: Date.now() - 62000, toolCalls: 9 }
}

test('registers native activity item content and icon slots without a custom panel section, and all eight locale contracts match', async t => {
  const p = page(t, false)
  assert.deepEqual(p.slots.map(slot => slot.name), [CONFIG_SLOT, TOOL_VIEW_SLOT, ACTIVITY_CONTENT, ACTIVITY_ICON])
  const toolView = p.slots.find(slot => slot.name === TOOL_VIEW_SLOT)!
  assert.equal(toolView.options.key, 'acp_tool')
  assert.equal(toolView.options.locale, 'acpSessions')
  const content = p.slots.find(slot => slot.name === ACTIVITY_CONTENT)!
  assert.equal(content.options.key, 'acp-activity')
  assert.equal(content.options.locale, 'acpAgents')
  const icon = p.slots.find(slot => slot.name === ACTIVITY_ICON)!
  assert.equal(icon.options.key, 'acp-activity')
  assert.equal(p.ctx.locale.namespaceCount, 2)
  assert.ok(p.ctx.locale.hasNamespace('acpAgents'))
  assert.ok(p.ctx.locale.hasNamespace('acpSessions'))
  assert.deepEqual(Object.keys(p.ctx.locale.getNamespace('acpAgents') ?? {}).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(p.ctx.locale.getNamespace('acpSessions') ?? {}).sort(), ['en', 'zh'])
  for (const lang of ['de', 'es', 'fr', 'ja', 'pt', 'ru'] as const) {
    p.ctx.locale.setLocale(lang)
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
  }
  assertEightLocaleParity(p.ctx.locale.getNamespace('acpAgents'))
  assertEightLocaleParity(p.ctx.locale.getNamespace('acpSessions'))
})

test('sessionPanelActivities source projects expand actions, weights, disambiguation, exact statusText, and locale revisions', async t => {
  const p = page(t)
  assert.equal(p.activitySources.length, 1)
  const [source] = p.activitySources
  assert.ok(source)
  assert.equal(source.id, 'acp-activity')
  assert.equal(source.order, 210)
  assert.equal(source.title(), 'ACP 运行详情')

  let notifications = 0
  const obs = p.observe('collapsed', () => { notifications += 1 })
  assert.deepEqual(obs.getSnapshot(), [])
  assert.equal(p.requests.length, 1)
  await p.respond(0, [])
  p.setSessionRunning('collapsed', true)
  assert.equal(p.requests.length, 2, 'starting the parent turn triggers discovery polling even when the panel is collapsed')

  const now = Date.now()
  const rowStarting = { ...row('a', 'starting'), agentName: 'agent-1', currentTool: 'read_file', prompt: '核对分帧' }
  const rowRunning = { ...row('b', 'running'), title: '同名任务' }
  const rowDup = { ...row('c', 'running'), title: '同名任务' }
  const states = ['completed', 'cancelled', 'timeout', 'error', 'refusal', 'max-tokens'] as const
  const settledRows = states.map(state => ({ ...row(state, state), endedAt: now }))
  await p.respond(1, [rowStarting, rowRunning, rowDup, ...settledRows])
  assert.equal(notifications, 1)

  const snap = obs.getSnapshot()
  assert.equal(obs.getSnapshot(), snap, 'snapshot identity is memoized while rows and locale revision are unchanged')

  assert.deepEqual(snap[0], {
    id: 'a',
    status: 'running',
    text: `${rowStarting.title} · agent-1`,
    time: rowStarting.startedAt,
    action: { kind: 'expand' },
    details: {
      title: rowStarting.title,
      statusText: '启动中',
      description: ['agent-1 · codex · astra', '当前工具: read_file', '核对分帧'],
    },
  })
  assert.equal(snap[1]!.text, '同名任务 · b')
  assert.equal(snap[2]!.text, '同名任务 · c')
  assert.equal(snap[1]!.weight, undefined)

  const expectedStatuses = [
    ['completed', 'done', '已完成'],
    ['cancelled', 'canceled', '已取消'],
    ['timeout', 'failed', '已超时'],
    ['error', 'failed', '失败'],
    ['refusal', 'failed', '已拒绝'],
    ['max-tokens', 'failed', '已达 token 上限'],
  ] as const
  expectedStatuses.forEach(([id, status, statusText], offset) => {
    const item = snap[3 + offset]!
    assert.equal(item.id, id)
    assert.equal(item.status, status)
    assert.equal(item.weight, 0)
    assert.deepEqual(item.action, { kind: 'expand' })
    assert.equal(item.details?.statusText, statusText)
    assert.deepEqual(item.details?.usage, { durationMs: 62000 })
  })

  p.setLocale('en')
  assert.equal(notifications, 2, 'locale revision updates notify subscribers')
  const enSnap = obs.getSnapshot()
  assert.notEqual(enSnap, snap)
  assert.equal(enSnap[0]!.details?.statusText, 'Starting')
  assert.equal(enSnap[5]!.details?.statusText, 'Timed out')
  assert.equal(enSnap[8]!.details?.statusText, 'Token limit reached')
})

test('expanded activity content drawer renders multiline prompt, live timer, exact terminal state, and hides missing rows', async t => {
  const p = page(t)
  const sessionId = 'α & /?𠮷'
  const prompt = '核对分帧 🐳\n\n  保留原有缩进和 <原始文本>'
  const first = { ...row('A', 'running'), agentName: 'agent-1', currentTool: 'read file', prompt }
  const second = { ...row('B', 'running'), title: first.title, agentName: 'agent-2', model: 'model B' }

  const obs = p.observe(sessionId)
  assert.deepEqual(p.requests[0]!.url.searchParams.getAll('sessionId'), [sessionId])
  await p.respond(0, [first, second, { ...first, id: 'invalid', agentName: {} }])
  assert.equal(obs.getSnapshot().length, 2)

  await p.showDrawer(sessionId, 'missing')
  assert.equal(p.container.innerHTML, '')

  await p.showDrawer(sessionId, 'B')
  const panelB = () => p.container.querySelector('dl')!
  assert.match(panelB().textContent ?? '', /model B/)
  assert.doesNotMatch(panelB().textContent ?? '', /原始任务/)

  await p.showDrawer(sessionId, 'A')
  const stateNode = () => p.container.querySelector<HTMLElement>('.acp-activity-state')!
  const stateDot = () => stateNode().querySelector<HTMLElement>('[data-primitive="StateDot"]')!
  const promptNodes = () => p.container.querySelectorAll<HTMLElement>('.acp-prompt')
  assert.equal(p.container.querySelectorAll('style').length, 0, 'activity drawer must not mount per-instance <style>')
  assert.equal(stateNode().getAttribute('data-state'), 'running')
  assert.equal(stateDot().getAttribute('data-state'), 'ongoing')
  assert.equal(stateNode().textContent?.trim(), '进行中')
  assert.equal(promptNodes()[0]!.textContent, prompt)
  for (const value of ['codex', 'astra', 'read file', '9', '1:02']) {
    assert.ok((panelB().textContent ?? '').includes(value), value)
  }

  await p.tick(1000)
  assert.match(panelB().textContent ?? '', /1:03/)

  await p.tick(1500)
  const settled = { ...first, state: 'timeout' as const, endedAt: Date.now() }
  await p.respond(1, [second, settled])
  assert.equal(stateNode().getAttribute('data-state'), 'timeout')
  assert.equal(stateDot().getAttribute('data-state'), 'error')
  assert.equal(stateNode().textContent?.trim(), '已超时')
  assert.doesNotMatch(panelB().textContent ?? '', /read file|model B/)
  assert.equal(promptNodes()[0]!.textContent, prompt)
  const frozenText = panelB().textContent ?? ''
  await p.tick(2000)
  assert.equal(panelB().textContent ?? '', frozenText, 'terminal elapsed time is frozen')
})

test('a delegation waiting for its parent stays live in the summary, hover card and drawer', async t => {
  const p = page(t)
  const obs = p.observe('parent')
  const waiting = { ...row('A', 'awaitingApproval'), agentName: 'agent-1' }
  await p.respond(0, [waiting])
  const [item] = obs.getSnapshot()
  assert.ok(item)
  assert.equal(item.status, 'waiting')
  assert.equal(item.weight, undefined)
  assert.equal(item.text, `等待主智能体审批 · ${waiting.title} · agent-1`)
  assert.equal(item.details?.statusText, '等待主智能体审批')
  await p.showDrawer('parent', 'A')
  assert.match(p.container.textContent ?? '', /等待主智能体审批/u)
  await p.tick(1000)
  assert.match(p.container.textContent ?? '', /1:03/u)
  await p.tick(1500)
  await p.respond(1, [{ ...waiting, state: 'running' }])
  assert.equal(obs.getSnapshot()[0]!.text, `${waiting.title} · agent-1`)
  assert.match(p.container.textContent ?? '', /进行中/u)
})

test('stays empty for an idle session without valid activity and does not poll', async t => {
  const p = page(t)
  const obs = p.observe('past')
  await p.respond(0, [
    { ...row('broken', 'completed'), title: {} },
    { ...row('broken prompt', 'completed'), prompt: {} },
  ])
  assert.deepEqual(obs.getSnapshot(), [])
  await p.tick(60000)
  assert.equal(p.requests.length, 1, 'empty idle sessions do not poll')
})

test('ending the parent turn during discovery refetches once to pick up a late background call', async t => {
  const p = page(t)
  p.setSessionRunning('parent', true)
  const obs = p.observe('parent')
  p.setSessionRunning('parent', false)
  assert.equal(p.requests.length, 1)
  assert.equal(p.requests[0]!.signal.aborted, false)
  await p.respond(0, [])
  assert.equal(p.requests.length, 2)
  await p.respond(1, [row('late', 'running')])
  assert.equal(obs.getSnapshot()[0]?.id, 'late')
  await p.tick(2500)
  assert.equal(p.requests.length, 3)
})

test('an idle session retries a failed first read, restores history, then stops polling', async t => {
  const p = page(t)
  const obs = p.observe('past')
  await act(async () => { p.requests[0]!.resolve(new Response(null, { status: 503 })) })
  await p.tick(8000)
  assert.equal(p.requests.length, 2, 'the first failure is retried')
  await act(async () => { p.requests[1]!.resolve(new Response(null, { status: 503 })) })
  await p.tick(8000)
  assert.equal(p.requests.length, 2, 'consecutive failures back off')
  await p.tick(8000)
  assert.equal(p.requests.length, 3)
  await p.respond(2, [{ ...row('past job', 'completed'), endedAt: Date.now() - 60000 }])
  assert.equal(obs.getSnapshot()[0]?.id, 'past job')
  await p.tick(60000)
  assert.equal(p.requests.length, 3)
})

test('a temporarily unavailable background call retries and an access denial clears its rows', async t => {
  const p = page(t)
  const obs = p.observe('background')
  await p.respond(0, [row('active', 'running')])
  await p.tick(2500)
  await act(async () => { p.requests[1]!.resolve(new Response(null, { status: 503 })) })
  assert.equal(obs.getSnapshot()[0]?.details?.statusText, '进行中', 'transient failure preserves the row')
  await p.tick(8000)
  await p.respond(2, [row('active', 'running')])
  assert.equal(obs.getSnapshot()[0]?.details?.statusText, '进行中')
  await p.tick(2500)
  await act(async () => { p.requests[3]!.resolve(new Response(null, { status: 403 })) })
  assert.deepEqual(obs.getSnapshot(), [])
  await p.tick(60000)
  assert.equal(p.requests.length, 4)
})

test('session switches, hidden pages and releases abort pending work and discard stale responses', async t => {
  const p = page(t)
  const one = p.observe('one')
  one.release()
  const two = p.observe('two')
  assert.ok(p.requests[0]!.signal.aborted)
  await p.respond(0, [row('stale', 'running')])
  assert.deepEqual(two.getSnapshot(), [])
  await p.visibility(true)
  assert.ok(p.requests[1]!.signal.aborted)
  await p.respond(1, [row('also stale', 'running')])
  await p.tick(60000)
  assert.deepEqual(two.getSnapshot(), [])
  assert.equal(p.requests.length, 2)
  await p.visibility(false)
  const history = { ...row('finished', 'completed'), endedAt: Date.now() - 45000 }
  await p.respond(2, [history])
  assert.equal(two.getSnapshot()[0]?.id, 'finished')
  two.release()
  const three = p.observe('three')
  three.release()
  assert.ok(p.requests[3]!.signal.aborted)
  await p.visibility(true)
  await p.visibility(false)
  assert.equal(p.requests.length, 4)
})
